const axios = require("axios"), { YabooksApp } = require("./app.js");
const { DISCOVERY_PATH, Tunnel, TunnelServer, AppConnector } = require("./tunnel.js");

// The reverse tunnel is deactivated for now due to a security concern: the discovery endpoint is not authenticated, so
// anyone can make the web app send a login request to any base url, including internal addresses (server-side request
// forgery), and could open tunnels to it as well. Before activating the tunnel, verify the license key before contacting
// the base url or issuing a ticket, and block internal addresses.
// NOTE: the login request to the provided base url is also sent while the tunnel is deactivated.
const TUNNEL_ENABLED = false;

module.exports = (
{
    getLicenseKey()
    {
        return process.env.YABOOKS_APP_LICENSE_KEY;
    },

    async registerApp(appDetails = {},
        baseUrl = process.env.YABOOKS_CORE_BASE_URL,
        appId = process.env.YABOOKS_APP_ID,
        secret = process.env.YABOOKS_APP_SECRET,
        tunnel = null)
    {
        try
        {
            // check if base url is a http(s) url
            if(typeof baseUrl !== "string" || baseUrl.indexOf("http") !== 0)
                throw new Error("a valid base url to Yabooks core must be provided");

            // remove trailing slash from base url if provided
            if(baseUrl.substring(baseUrl.length - 1) === "/")
                baseUrl = baseUrl.substring(0, baseUrl.length - 1);

            // TODO proxy for appDetails.link, appDetails.icon, appDetails.redirect_uris,

            // log in to Yabooks core
            let url = `${baseUrl}/api/v1/apps/${appId}`;
            let session = await axios({ method: "POST", url: `${url}/session`, data: { secret }, ...tunnel?.route(`${url}/session`) });

            // raise an error if logging in was not successful
            if(!session || !session.data || !session.data.token)
                throw new Error("could not log in to Yabooks core");

            // register app with Yabooks core
            let headers = { authorization: `Bearer ${session.data.token}` };
            await axios({ method: "PATCH", url, data: appDetails, headers, ...tunnel?.route(url) });
            return new YabooksApp(baseUrl, { ...appDetails, _id: appId, secret }, session.data.token, null, tunnel);
        }
        catch(error)
        {
            // re-throw error
            throw new Error("could not register Yabooks app", { cause: error });
        }
    },

    /**
     * Lets a core connect to this publicly available web app. If the core is not accessible from here, it is asked to open a tunnel (if enabled).
     *
     * WARNING: This adds the discovery endpoint `POST /.well-known/yabooks-app`, which is not authenticated. Anyone who can reach
     * it can make this server send a login request to any base url, including internal addresses (server-side request forgery),
     * as the license key is only passed to `onConnect` afterwards. Do not expose it to the internet until the license key is
     * verified before the base url is contacted and internal addresses are blocked.
     *
     * @param {object} expressApp
     * @param {object} appDetails
     * @param {function(string, YabooksApp)} onConnect called with license key and core connection on every (re)connect; throw to reject
     */
    configureWebAppAsDiscoverableApp(expressApp, appDetails, onConnect)
    {
        let tunnelServer = new TunnelServer();

        expressApp.post(DISCOVERY_PATH, async (req, res) =>
        {
            try
            {
                let { baseUrl, appId, secret, licenseKey, forceTunnel } = { ...req.query, ...await readJsonBody(req) };

                // check if base url is a http(s) url
                if(typeof baseUrl !== "string" || !/^https?:\/\//i.test(baseUrl) || !URL.canParse(baseUrl))
                    throw new Error("a valid base url to Yabooks core must be provided");

                // app id becomes part of urls
                if(!/^[\w-]+$/.test(appId))
                    throw new Error("a valid app id must be provided");

                if(!(TUNNEL_ENABLED && String(forceTunnel) === "true") && await isCoreAccessible(baseUrl, appId, secret))
                {
                    let coreConnection = await module.exports.registerApp(appDetails, baseUrl, appId, secret);
                    await onConnect(licenseKey, coreConnection);
                    return res.json({ success: true });
                }

                if(!TUNNEL_ENABLED)
                    throw new Error("Yabooks core is not accessible at the provided base url");

                // ask core to open a tunnel and register as soon as it is established
                let ticket = tunnelServer.issueTicket(req.socket.server, async (webSocket) =>
                {
                    let tunnel;
                    try
                    {
                        tunnel = await Tunnel.open(webSocket, baseUrl);
                        let coreConnection = await module.exports.registerApp(appDetails, baseUrl, appId, secret, tunnel);
                        await onConnect(licenseKey, coreConnection);
                        await tunnel.confirm();
                    }
                    catch(error)
                    {
                        if(tunnel)
                            tunnel.reject(error?.message || error);
                        else webSocket.terminate();
                    }
                });
                res.status(202).json({ tunnel: { ticket } });
            }
            catch(error)
            {
                res.status(500).json({ error: error?.message || String(error) });
            }
        });
    },

    /**
     * Counterpart of configureWebAppAsDiscoverableApp, to be used by the core: connects it to a web app and keeps the tunnel open, if one is needed.
     * @param {object} options
     * @param {string} options.appUrl public url of the web app
     * @param {string} options.baseUrl url at which users access the core
     * @param {string} options.appId
     * @param {string} options.secret
     * @param {string} [options.licenseKey]
     * @param {string} [options.localUrl] url at which the core is accessible from this process (defaults to baseUrl)
     * @param {boolean} [options.forceTunnel] do not let the app try to access the core directly
     * @returns {AppConnector} emits "connect" and "disconnect", reconnects until close() is called
     */
    connectToDiscoverableApp(options)
    {
        if(!TUNNEL_ENABLED)
            throw new Error("connecting to discoverable apps is deactivated, see TUNNEL_ENABLED");

        return new AppConnector(options);
    }
});

// check if core can be accessed directly by trying to log in
async function isCoreAccessible(baseUrl, appId, secret)
{
    try
    {
        let session = await axios.post(`${baseUrl.replace(/\/$/, "")}/api/v1/apps/${appId}/session`, { secret }, { signal: AbortSignal.timeout(10_000) });
        return !!session.data?.token;
    }
    catch(x)
    {
        return false;
    }
}

// read body of an express request, regardless of whether the app uses a body parser
async function readJsonBody(req)
{
    if(req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body))
        return req.body;

    let body = "";
    if(!req.readableEnded)
        for await(let chunk of req.setEncoding("utf8"))
            if((body += chunk).length > 100_000)
                throw new Error("request body too large");

    return body ? JSON.parse(body) : {};
}
