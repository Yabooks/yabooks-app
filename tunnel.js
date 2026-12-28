/**
 * Reverse tunnel, which lets a publicly available web app access a core that is not reachable from the internet.
 *
 * The core opens a websocket to the web app. Within that websocket, a HTTP/2 session with swapped roles is used for
 * multiplexing: for each connection to the core, the web app opens a CONNECT stream, which the core's side of the tunnel
 * pipes to the core's own http(s) port. The web app cannot choose another target.
 */
const http = require("node:http"), http2 = require("node:http2"), net = require("node:net"), tls = require("node:tls");
const { randomBytes } = require("node:crypto"), { pipeline } = require("node:stream"), { EventEmitter, once } = require("node:events");
const axios = require("axios"), { WebSocket, WebSocketServer, createWebSocketStream } = require("ws");

const DISCOVERY_PATH = "/.well-known/yabooks-app", TUNNEL_PATH = "/.well-known/yabooks-core-tunnel";
const TICKET_LIFETIME = 60_000, MAX_PENDING_TICKETS = 1000, HANDSHAKE_TIMEOUT = 15_000, PING_INTERVAL = 25_000;
const MAX_PAYLOAD = 16 * 1024 * 1024, REJECTED = 4001;

// the default memory limit of 10 MB per session would abort uploads of larger documents
const http2Options = { settings: { initialWindowSize: 1024 * 1024, enablePush: false }, maxSessionMemory: 1024 };

// detects connections that died silently and keeps proxies from closing idle ones
function keepAlive(session)
{
    let alive = true;
    const timer = setInterval(() =>
    {
        if(!alive)
            return session.destroy(new Error("tunnel timed out"));

        alive = false;
        try { session.ping(err => { alive = !err; }); }
        catch(x) { session.destroy(); }
    }, PING_INTERVAL);

    timer.unref();
    session.once("close", () => clearInterval(timer));
}

// provides two connected sockets, using a loopback server that accepts nothing but this one connection
async function createSocketPair()
{
    const server = net.createServer();
    try
    {
        await once(server.listen(0, "127.0.0.1"), "listening");
        const accepted = new Map();
        server.on("connection", socket => accepted.set(socket.remotePort, socket.on("error", () => {})));

        const near = net.connect(server.address().port, "127.0.0.1").on("error", () => {});
        await once(near, "connect");
        while(!accepted.has(near.localPort))
            await once(server, "connection", { signal: AbortSignal.timeout(HANDSHAKE_TIMEOUT) });

        const far = accepted.get(near.localPort);
        accepted.delete(near.localPort);
        accepted.forEach(stranger => stranger.destroy());
        return [ near.setNoDelay(), far.setNoDelay() ];
    }
    finally
    {
        server.close();
    }
}

// Makes a websocket usable as a network socket. HTTP/2 sessions could run on the websocket's stream directly, but Node.js
// then crashes with an internal assertion error (JSStreamSocket.doWrite) if the stream is closed while data is being sent.
async function toSocket(webSocket)
{
    const stream = createWebSocketStream(webSocket); // buffers incoming data from now on
    stream.on("error", () => {});

    const [ near, far ] = await createSocketPair();
    pipeline(stream, far, stream, () => { far.destroy(); webSocket.terminate(); });
    return near;
}

/** The web app's end of an established tunnel. */
class Tunnel
{
    static async open(webSocket, baseUrl)
    {
        return new Tunnel(webSocket, await toSocket(webSocket), baseUrl);
    }

    constructor(webSocket, socket, baseUrl)
    {
        this.webSocket = webSocket;
        this.baseUrl = baseUrl.replace(/\/$/, "");
        this.host = new URL(baseUrl).host;

        this.session = http2.connect("http://yabooks-core", { createConnection: () => socket, ...http2Options });
        this.session.on("error", () => {}); // pending requests fail on their own
        keepAlive(this.session);

        this.agent = new http.Agent({ maxSockets: 100 });
        this.agent.createConnection = () => this.openConnection();
    }

    openConnection()
    {
        if(this.session.closed || this.session.destroyed)
            throw new Error("tunnel to Yabooks core is closed");

        const connection = this.session.request({ ":method": "CONNECT", ":authority": "yabooks-core" });

        // http clients expect these methods of a network socket
        for(const method of [ "setKeepAlive", "setNoDelay", "ref", "unref" ])
            connection[method] = () => connection;

        return connection;
    }

    // provides the axios options to send a request through the tunnel, or none if the url does not belong to the core
    route(url)
    {
        if(url === this.baseUrl || url.startsWith(this.baseUrl + "/"))
            url = url.substring(this.baseUrl.length) || "/";
        else if(!url.startsWith("/"))
            return {};

        // no need for another layer of encryption within the tunnel, even if the core's base url is a https url
        return { url: `http://${this.host}${url}`, httpAgent: this.agent, proxy: false };
    }

    // tells the core that the app has been registered successfully
    async confirm()
    {
        await new Promise((resolve, reject) =>
        {
            const request = this.session.request({ ":method": "POST", ":path": "/connected" }, { endStream: true });
            request.once("error", reject);
            request.once("close", resolve);
            request.resume();
        });
    }

    reject(reason)
    {
        // the reason of a websocket's closure is limited to 123 bytes
        this.webSocket.close(REJECTED, Buffer.from(String(reason)).subarray(0, 120).toString("latin1").replace(/[^\x20-\x7e]/g, "?"));
        setTimeout(() => this.session.destroy(), 1000).unref();
    }
}

/** Accepts tunnels on the http server of a web app. */
class TunnelServer
{
    constructor()
    {
        this.tickets = new Map();
        this.httpServers = new WeakSet();
        this.webSocketServer = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD });
    }

    // returns a ticket, which entitles to open one tunnel within the next minute
    issueTicket(httpServer, onTunnel)
    {
        if(typeof httpServer?.on !== "function")
            throw new Error("http server does not support tunnels");

        for(const [ ticket, { expires } ] of this.tickets)
            if(expires < Date.now())
                this.tickets.delete(ticket);

        if(this.tickets.size >= MAX_PENDING_TICKETS)
            throw new Error("too many pending tunnels");

        if(!this.httpServers.has(httpServer))
        {
            this.httpServers.add(httpServer);
            httpServer.on("upgrade", (req, socket, head) => this.handleUpgrade(httpServer, req, socket, head));
        }

        const ticket = randomBytes(32).toString("hex");
        this.tickets.set(ticket, { expires: Date.now() + TICKET_LIFETIME, onTunnel });
        return ticket;
    }

    handleUpgrade(httpServer, req, socket, head)
    {
        if(!req.url.split("?")[0].endsWith(TUNNEL_PATH))
        {
            // leave other websockets to the app, but do not keep connections open that nobody cares about
            if(httpServer.listenerCount("upgrade") === 1)
                socket.destroy();
            return;
        }

        const ticket = String(req.headers.authorization).replace(/^Bearer /, ""), pending = this.tickets.get(ticket);
        this.tickets.delete(ticket);

        if(!pending || pending.expires < Date.now())
            return socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");

        this.webSocketServer.handleUpgrade(req, socket, head, pending.onTunnel);
    }
}

/**
 * The core's end: connects the core to a web app and keeps it connected.
 * Events: "connect" ({ tunnel: boolean }) once the app is registered, "disconnect" (Error) if connecting failed or the
 * tunnel was closed. It reconnects automatically until close() is called.
 */
class AppConnector extends EventEmitter
{
    constructor({ appUrl, baseUrl, appId, secret, licenseKey, localUrl = baseUrl, forceTunnel = false, minRetryDelay = 1000, maxRetryDelay = 300_000 })
    {
        super();
        this.appUrl = String(appUrl).replace(/\/$/, "");
        this.request = { baseUrl, appId: String(appId), secret, licenseKey, forceTunnel };
        this.target = new URL(localUrl);
        this.minRetryDelay = this.retryDelay = minRetryDelay;
        this.maxRetryDelay = maxRetryDelay;
        this.closed = false;

        if(!/^https?:$/.test(new URL(this.appUrl).protocol) || !/^https?:$/.test(this.target.protocol))
            throw new Error("appUrl and localUrl must be http(s) urls");

        this.connect();
    }

    async connect()
    {
        try
        {
            const { data } = await axios.post(this.appUrl + DISCOVERY_PATH, this.request, { maxRedirects: 0, timeout: 60_000 });
            if(this.closed)
                return;

            if(data?.tunnel?.ticket)
                this.openTunnel(data.tunnel.ticket);
            else if(data?.success)
                this.emit("connect", { tunnel: false });
            else throw new Error("not a discoverable Yabooks app");
        }
        catch(x)
        {
            this.retry(new Error("could not connect to app: " + (x?.response?.data?.error || x?.message || x)));
        }
    }

    openTunnel(ticket)
    {
        const webSocket = this.webSocket = new WebSocket(this.appUrl.replace(/^http/i, "ws") + TUNNEL_PATH,
            { headers: { authorization: `Bearer ${ticket}` }, handshakeTimeout: HANDSHAKE_TIMEOUT, maxPayload: MAX_PAYLOAD });
        let error;

        webSocket.on("error", x => { error = x; });
        webSocket.once("close", (code, reason) =>
            this.retry(new Error(code === REJECTED ? `app rejected connection: ${reason}` : `tunnel closed: ${error?.message || code}`)));

        const server = http2.createServer(http2Options);
        server.on("session", session =>
        {
            session.on("error", () => {});
            keepAlive(session);
        });
        server.on("sessionError", () => {});
        server.on("stream", (stream, headers) => this.handleStream(stream, headers));
        webSocket.once("open", () => toSocket(webSocket).then(
            socket => server.emit("connection", socket), x => { error = x; webSocket.terminate(); }));
    }

    handleStream(stream, headers)
    {
        stream.on("error", () => {});

        if(headers[":method"] !== "CONNECT")
        {
            const known = headers[":path"] === "/connected";
            stream.respond({ ":status": known ? 204 : 404 }, { endStream: true });

            if(known)
            {
                this.retryDelay = this.minRetryDelay;
                this.emit("connect", { tunnel: true });
            }
            return;
        }

        const secure = this.target.protocol === "https:", host = this.target.hostname.replace(/^\[|\]$/g, "");
        const options = { host, port: Number(this.target.port) || (secure ? 443 : 80), ...(secure && !net.isIP(host) ? { servername: host } : {}) };
        const socket = secure ? tls.connect(options) : net.connect(options);

        stream.respond({ ":status": 200 });
        pipeline(stream, socket, stream, () => { socket.destroy(); stream.destroy(); });
    }

    retry(error)
    {
        if(this.closed)
            return;

        this.timer = setTimeout(() => this.connect(), this.retryDelay);
        this.retryDelay = Math.min(this.retryDelay * 2, this.maxRetryDelay);
        this.emit("disconnect", error);
    }

    close()
    {
        this.closed = true;
        clearTimeout(this.timer);
        this.webSocket?.terminate();
    }
}

module.exports = { DISCOVERY_PATH, Tunnel, TunnelServer, AppConnector };
