import fs from "fs";
import dotenv from "dotenv";
import { google } from "googleapis";

dotenv.config();

const creds = JSON.parse(fs.readFileSync("./secrets/drive-oauth.json", "utf8"));
const token = JSON.parse(fs.readFileSync("./secrets/token.json", "utf8"));

const conf = creds.installed || creds.web;
const { client_id, client_secret, redirect_uris } = conf;
const redirectUri = (redirect_uris && redirect_uris.length > 0)
    ? redirect_uris[0]
    : "http://localhost";

const auth = new google.auth.OAuth2(client_id, client_secret, redirectUri);
auth.setCredentials(token);
const drive = google.drive({ version: "v3", auth });

async function listFilesInFolder() {
    const folderId = process.env.DRIVE_FOLDER_ID;
    if (!folderId) {
        console.error("❌ Missing DRIVE_FOLDER_ID in .env");
        return;
    }

    try {
        const res = await drive.files.list({
            q: `'${folderId}' in parents and trashed = false`,
            fields: "files(id, name, mimeType, modifiedTime)",
        });

        console.log("📂 Files in your RAG folder:");
        res.data.files.forEach((file) => {
            console.log(`- ${file.name} (${file.mimeType})`);
        });
    } catch (err) {
        console.error("❌ Error listing files:", err.message);
    }
}

listFilesInFolder();
