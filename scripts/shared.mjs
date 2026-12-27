import fs from "fs";
import dotenv from "dotenv";
import fetch from "node-fetch";
import { google } from "googleapis";

dotenv.config();

export function createDrive() {
    const creds = JSON.parse(fs.readFileSync("./secrets/drive-oauth.json", "utf8"));
    const token = JSON.parse(fs.readFileSync("./secrets/token.json", "utf8"));
    const { client_id, client_secret, redirect_uris } = creds.installed || creds.web;
    const auth = new google.auth.OAuth2(client_id, client_secret, redirect_uris?.[0] || "http://localhost");
    auth.setCredentials(token);
    return google.drive({ version: "v3", auth });
}

export function queryVectorize(vector, topK) {
    const { CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, VECTORIZE_INDEX } = process.env;
    const url = `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/vectorize/v2/indexes/${VECTORIZE_INDEX}/query`;
    return fetch(url, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${CLOUDFLARE_API_TOKEN}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ vector, topK, includeMetadata: true }),
    });
}
