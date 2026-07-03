import fs from "fs";
import readline from "readline";
import { google } from "googleapis";
import open from "open";

const SCOPES = ["https://www.googleapis.com/auth/drive.readonly"];
const TOKEN_PATH = "./secrets/token.json";

function getAuthClient() {
    const creds = JSON.parse(fs.readFileSync("./secrets/drive-oauth.json", "utf8"));

    // Detect if credentials are under "installed" or "web"
    const conf = creds.installed || creds.web;

    if (!conf) {
        throw new Error("Invalid OAuth JSON format. Expected 'installed' or 'web' key.");
    }

    const { client_secret, client_id, redirect_uris } = conf;
    return new google.auth.OAuth2(client_id, client_secret, redirect_uris[0]);
}


function askCode(authUrl) {
    return new Promise(async (resolve) => {
        console.log("\nAuthorize this app by visiting this URL:\n", authUrl);
        await open(authUrl);
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        rl.question("\nEnter the code here: ", (code) => {
            rl.close();
            resolve(code.trim());
        });
    });
}

async function authorize() {
    const oAuth2Client = getAuthClient();
    if (fs.existsSync(TOKEN_PATH)) {
        oAuth2Client.setCredentials(JSON.parse(fs.readFileSync(TOKEN_PATH)));
        console.log("✅ Existing token loaded.");
        return oAuth2Client;
    }

    const authUrl = oAuth2Client.generateAuthUrl({
        access_type: "offline",
        scope: SCOPES,
    });

    const code = await askCode(authUrl);
    const { tokens } = await oAuth2Client.getToken(code);
    oAuth2Client.setCredentials(tokens);
    fs.writeFileSync(TOKEN_PATH, JSON.stringify(tokens, null, 2));
    console.log("✅ New token saved to", TOKEN_PATH);
    return oAuth2Client;
}

authorize();
