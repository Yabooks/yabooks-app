# set up

## install package

```bash
npm install git@github.com:Yabooks/yabooks-app.git
```

## use in a local Yabooks app
The following code snippet shows how to register a Yabooks app, which can be locally installed and started by the Yabooks core.
This way, the module will receive all information to communicate with the Yabooks core through environment variables.

```js
const YabooksCore = require("yabooks-app");

let licenseKey = YabooksCore.getLicenseKey();

let core = await YabooksCore.registerApp({
    bundle_id: "com.example.test",
    name: "My Local App",
    link: "http://localhost:8080/",
    api: "http://localhost:8080",
    icon: "http://localhost:8080/icon.svg",
    redirect_uris: [ "http://localhost:8080/oauth" ]
});
```

## use in a publicly available web apps
The following code snippet shows how to implement a Yabooks app, which is installed remotely and can be discovered by the Yabooks core.
This way, the module will receive all information to communicate with the Yabooks core once the Yabooks core discovers it and connects with it.

```js
const YaBooksCore = require("yabooks-app");

let appDetails = {
    bundle_id: "com.example.test",
    name: "My Local App",
    link: "http://localhost:8080/",
    icon: "http://localhost:8080/icon.svg",
    redirect_uris: [ "http://localhost:8080/oauth" ]
};

YabooksCore.configureWebAppAsDiscoverableApp(expressApp, appDetails, function(licenseKey, core) {
    // store core connection associated with the license key for later use
    // function will be called on every (re)connect
});
```

Throw an error within the function to reject a connection, e.g. if the license key is unknown.

### cores that are not reachable from the internet
**The tunnel and `connectToDiscoverableApp` are currently deactivated** (see `TUNNEL_ENABLED` in `index.js`), as the discovery endpoint is not authenticated yet.
Until then, the core must be reachable from the web app via its base URL; otherwise, the connection attempt fails with status 500. The following describes the behavior once activated.

If the web app cannot access the core at its base URL, the core is asked to open a tunnel (a websocket to `/.well-known/yabooks-core-tunnel`).
The `core` object then sends its requests through that tunnel; there is nothing to change in the app. Please note:
- A reverse proxy in front of the web app must support websockets.
- If the web app runs in multiple processes, both requests of a core must reach the same process (sticky sessions), and the `core` object only works in that process.
- After a reconnect, use the new `core` object. Requests of the old one fail, as its tunnel is closed.
- Only the core is accessible through the tunnel, not other apps (`core.app()`) running next to it.

### connecting a core to a web app
This is the counterpart, which runs on the core's side. It reconnects automatically until `close()` is called.

```js
let connection = YabooksCore.connectToDiscoverableApp({
    appUrl: "https://app.example.com", // use https, as the app's secret is transmitted
    baseUrl: "https://yabooks.local", // where users access the core
    localUrl: "http://localhost:8080", // where the core is accessible from this process (defaults to baseUrl)
    appId, secret, licenseKey,
    forceTunnel: false // set to true to skip the attempt to access the core directly
});

connection.on("connect", ({ tunnel }) => console.log("connected", tunnel ? "through a tunnel" : "directly"));
connection.on("disconnect", (error) => console.warn(error.message)); // retries on its own
```

# communication with Yabooks core
Once the app is registered and the connection to the core is established, the `core` object can be used to communicate with the core.

```js
// call core API endpoints (get, post, put, patch, update, delete)
let identities = await core.get("/api/v1/identities");

// perform SQL statements on a SQLite document
await core.sql("507f1f77bcf86cd799439011", "insert into foo (bar) values (?)", [ "ACME, Inc." ]);

// enqueue a job for apps listening to event "queue.send-mail" (payload is the array of all further arguments)
let job = await core.enqueueJob("send-mail", 5, "office@example.com", { subject: "Hello" });
```

## processing queued jobs
To process jobs of a queue, register a webhook for event `queue.<queue name>` and report the outcome back to the core.
Respond with a 2xx status to accept a job; any other response makes the core try the next app listening to that queue.

```js
let core = await YabooksCore.registerApp({
    // ...
    webhooks: [ { event: "queue.send-mail", url: "http://localhost:8080/jobs/send-mail" } ]
});

expressApp.post("/jobs/send-mail", express.json(), async (req, res) => {
    // make sure that the job was really sent by the core
    if(await core.verifyAppToken(req) !== "yabooks-core")
        return res.status(401).send();

    res.status(202).send(); // accept job
    let [ recipient, mail ] = req.body.payload;

    try {
        await sendMail(recipient, mail);
        await core.reportJobResult(req.body.job._id, "success");
    }
    catch(x) {
        // "temporary_error" re-adds the job to the back of the queue, "permanent_error" marks it as failed
        await core.reportJobResult(req.body.job._id, "temporary_error", x.message);
    }
});
```

## communication in a user's context
To obtain a user session, an OAuth flow can be initiated:

```js
expressApp.get("/login", async (req, res) => {
    await core.oauth(res);
});

expressApp.get("/oauth", async (req, res) => {
    let context = await core.oauth(req);
    let authenticatedCoreConnection = core.asUser(context.token);
}):
```

# communication with another app

## sending a message
To send an API request to another app:

```js
let otherApp = await core.app("com.some-other-app");
let data = await otherApp.get("/api/endpoint");
```

## receiving a message
To verify which app an incoming API call comes from:

```js
expressApp.get("/api/endpoint", async (req, res) => {
    let senderAppId = await core.verifyAppToken(req);

    if(senderAppId)
        res.send(`Welcome, ${senderAppId}!`);
    else res.status(401).send("Sorry!");
});
```

`verifyAppToken` returns the ID of the app that sent the request, `"yabooks-core"` if it was sent by the core itself (e.g. webhooks), or `false` if the token is missing or invalid.
A valid token only proves who is calling. If an endpoint is meant for certain apps only, compare the returned ID as well.
