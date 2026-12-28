const axios = require("axios"), SqlString = require("sqlstring-sqlite"), jwt = require("jsonwebtoken"), log = require("./logger.js");

class YabooksApp
{
    constructor(baseUrl, appDetails, appSessionToken = null, userSessionToken = null, tunnel = null)
    {
        this.baseUrl = baseUrl;
        this.appDetails = appDetails;
        this.appSessionToken = appSessionToken;
        this.userSessionToken = userSessionToken;
        this.tunnel = tunnel; // only set if core is accessed through a reverse tunnel
    }

    getAppId()
    {
        return this.appDetails._id;
    }

    isSecondaryInstance()
    {
        return String(process.env.YABOOKS_IS_SECONDARY_INSTANCE).toLowerCase() === "true";
    }

    async app(appId) // provides a possibility to access other apps
    {
        let req = await this.get(`/api/v1/apps/${appId}`);
        let appBaseUrl = req.data.api;
        let appDetails = req.data;
        let appAccessToken = req.data.apiToken;
        return new YabooksApp(appBaseUrl, appDetails, appAccessToken);
    }

    /**
     * Verifies if a request from another app (or a webhook call from core) is authenticated.
     * @param {object|string} token express request or bearer token
     * @returns {Promise<string|false>} id of the app that sent the request ("yabooks-core" for core itself), or false
     */
    async verifyAppToken(token)
    {
        try
        {
            if(token.headers?.authorization) // extract token from a express request
                token = token.headers.authorization.substring("Bearer ".length);

            // only accept well-formed JWTs, as anything else (e.g. "..") could redirect the request to another core endpoint
            if(typeof token !== "string" || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token))
                return false;

            // read the id of the app that claims to have sent the request (not trustworthy until verified by core)
            let sender = jwt.decode(token)?.sub;
            if(typeof sender !== "string" || !/^[\w-]+$/.test(sender))
                return false;

            // let core verify signature, expiry, sender and that the token was issued for this app
            let payload = await this.get(`/api/v1/apps/${sender}/verify-token/${token}`);
            return payload.data?.sub === sender ? sender : false;
        }
        catch(x)
        {
            return false;
        }
    }

    async oauth(re, redirect_uri = this?.appDetails?.redirect_uris?.[0], state = "") // oauth(res) --> oauth(req) --> user session token
    {
        if(re.redirect) // treat `re` as express response
        {
            re.redirect(`${this.baseUrl}/oauth/auth?response_type=code&state=` + encodeURIComponent(state) +
                "&client_id=" + encodeURIComponent(this.getAppId()) +
                "&redirect_uri=" + encodeURIComponent(redirect_uri));
        }

        else if(re.query.code) // treat `re` as express request that is received via the callback url
            try
            {
                let data = await this.post("/oauth/token", { code: re.query.code, client_secret: this.appDetails.secret });
                return { token: data.data.token, state: re.query.state };
            }
            catch(x)
            {
                let msg = x?.response?.data?.error || x?.message || x;
                throw new Error("could not finalize oauth flow: " + msg, { cause: x });
            }

        else throw new Error(`express request or response expected, but ${re} provided`);
    }

    asUser(userSessionToken)
    {
        return new YabooksApp(this.baseUrl, this.appDetails, this.appSessionToken, userSessionToken, this.tunnel);
    }

    async coreRequest(httpMethod, url, data, config = {})
    {
        // skip "data" argument if a body-less http method is used
        if([ "GET", "get", "DELETE", "delete" ].includes(httpMethod))
        {
            config = data || {};
            data = undefined;
        }

        // prepend base url to core if provided url is not absolute
        if(url.indexOf("http") !== 0)
            url = this.baseUrl + url;

        // authenticate request
        if(!config.headers) config.headers = {};
        config.headers.authorization = `Bearer ${this.userSessionToken || this.appSessionToken}`;

        // send http request to core and return response
        return await axios({ method: httpMethod, url, data, ...config, ...this.tunnel?.route(url) });
    }

    async get(url, config)
    {
        return await this.coreRequest("GET", url, config);
    }

    async post(url, data, config)
    {
        return await this.coreRequest("POST", url, data, config);
    }

    async patch(url, data, config)
    {
        return await this.coreRequest("PATCH", url, data, config);
    }

    async put(url, data, config)
    {
        return await this.coreRequest("PUT", url, data, config);
    }

    async delete(url, data, config)
    {
        return await this.coreRequest("DELETE", url, data, config);
    }

    async sql(documentId, sql, params)
    {
        // document id is optional and defaults to "app-config"
        if([ "object", "undefined" ].includes(typeof sql))
        {
            params = sql;
            sql = documentId;
            documentId = "app-config";
        }

        // input validation
        if(typeof sql !== "string")
            throw new Error("provided SQL query is not a string");

        // escape SQL statement and forward to core via http request
        let query = SqlString.format(sql, params), isSelect = query.toLowerCase().includes("select");
        query = await this.post(`/api/v1/documents/${documentId}/sqlite?results=${isSelect}`, query, { headers: { "content-type": "application/sql" } });
        return query.data;
    }

    async documents(businessId, pipeline = [])
    {
        let query = await this.post(`/api/v1/businesses/${businessId}/documents/query`,
            JSON.stringify(pipeline), { headers: { "content-type": "application/json" } });
        return query.data;

    }

    /**
     * Enqueues a job, which core hands over to an app listening to event "queue.<queueName>".
     * @param {string} queueName
     * @param {number} [priority] jobs with a higher priority are dispatched first (core defaults to 5)
     * @param {...any} data stored as the job's payload (always an array of the passed arguments)
     * @returns {Promise<object>} the stored queue job
     */
    async enqueueJob(queueName, priority, ...data)
    {
        let url = `/api/v1/enqueue/${encodeURIComponent(queueName)}/job`;

        if(priority !== undefined && priority !== null)
            url += `?priority=${encodeURIComponent(priority)}`;

        let job = await this.post(url, JSON.stringify(data), { headers: { "content-type": "application/json" } });
        return job.data;
    }

    /**
     * Reports the outcome of a job this app accepted. A temporary error re-adds the job to the back of its queue.
     * @param {string} jobId
     * @param {"success"|"temporary_error"|"permanent_error"} outcome
     * @param {string} [message]
     * @param {any} [result] arbitrary JSON data stored with the report
     */
    async reportJobResult(jobId, outcome, message, result)
    {
        let response = await this.post(`/api/v1/jobs/${encodeURIComponent(jobId)}/result`, { outcome, message, result });
        return response.data;
    }

    async askYaCob(model = "gpt-4o-mini", messages = [], files = [])
    {
        // TODO
    }

    debug()
    {
        log("DEBUG", arguments);
    }

    info()
    {
        log("INFO", arguments);
    }

    warn()
    {
        log("WARN", arguments);
    }

    error()
    {
        log("ERROR", arguments);
    }
}

module.exports = { YabooksApp };
