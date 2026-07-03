import fs from "fs";
import dotenv from "dotenv";
import fetch from "node-fetch";
import { google } from "googleapis";

dotenv.config();

const { CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, VECTORIZE_INDEX, DRIVE_FOLDER_ID } = process.env;

// Setup Google Drive
const creds = JSON.parse(fs.readFileSync("./secrets/drive-oauth.json", "utf8"));
const token = JSON.parse(fs.readFileSync("./secrets/token.json", "utf8"));
const conf = creds.installed || creds.web;
const { client_id, client_secret, redirect_uris } = conf;
const redirectUri = redirect_uris?.[0] || "http://localhost";
const auth = new google.auth.OAuth2(client_id, client_secret, redirectUri);
auth.setCredentials(token);
const drive = google.drive({ version: "v3", auth });

// Recursively collect all files from Drive
async function collectAllFiles(folderId, allFiles = []) {
    const filesRes = await drive.files.list({
        q: `'${folderId}' in parents and trashed = false`,
        fields: "files(id, name, mimeType)",
    });

    if (filesRes.data.files) {
        for (const item of filesRes.data.files) {
            if (item.mimeType === "application/vnd.google-apps.folder") {
                await collectAllFiles(item.id, allFiles);
            } else {
                allFiles.push(item);
            }
        }
    }
    return allFiles;
}

// Query Vectorize to get ingested files
async function getIngestedFiles() {
    const dummyVector = new Array(768).fill(0);
    const url = `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/vectorize/v2/indexes/${VECTORIZE_INDEX}/query`;
    
    try {
        const res = await fetch(url, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${CLOUDFLARE_API_TOKEN}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                vector: dummyVector,
                topK: 100,
                includeMetadata: true,
            }),
        });

        const data = await res.json();
        
        if (!data.success) {
            if (data.errors?.[0]?.code === 40027) {
                return { error: "Index deleted", files: [] };
            }
            return { error: data.errors?.[0]?.message || "Unknown error", files: [] };
        }

        const matches = data.result?.matches || [];
        const fileMap = new Map();
        
        for (const match of matches) {
            const metadata = match.metadata || match.metadata_json || {};
            const filename = metadata.filename;
            const fileId = match.id ? match.id.split("-")[0] : null;
            
            if (filename && fileId) {
                if (!fileMap.has(fileId)) {
                    fileMap.set(fileId, {
                        filename: filename,
                        fileId: fileId,
                        chunkCount: 0
                    });
                }
                fileMap.get(fileId).chunkCount++;
            }
        }

        return { files: Array.from(fileMap.values()), totalChunks: matches.length };
    } catch (error) {
        return { error: error.message, files: [] };
    }
}

async function main() {
    console.log("📋 Comparing Drive files with ingested files...\n");
    
    // Get files from Drive
    console.log("📂 Fetching files from Google Drive...");
    const driveFiles = await collectAllFiles(DRIVE_FOLDER_ID);
    console.log(`✅ Found ${driveFiles.length} files in Drive\n`);
    
    // Get ingested files
    console.log("🔍 Querying Vectorize index...");
    const ingested = await getIngestedFiles();
    
    if (ingested.error) {
        console.error(`❌ Error querying index: ${ingested.error}`);
        if (ingested.error === "Index deleted") {
            console.log("\n💡 The index appears to be deleted. Recreate it with:");
            console.log("   npx wrangler vectorize create drive-index --dimensions=768 --metric=cosine");
        }
        return;
    }
    
    console.log(`✅ Found ${ingested.files.length} unique files in index (${ingested.totalChunks} total chunks)\n`);
    
    // Create maps for comparison
    const driveFileMap = new Map(driveFiles.map(f => [f.id, f]));
    const ingestedFileMap = new Map(ingested.files.map(f => [f.fileId, f]));
    
    // Find missing files
    const missingFromIndex = driveFiles.filter(f => !ingestedFileMap.has(f.id));
    const inIndexButNotInDrive = ingested.files.filter(f => !driveFileMap.has(f.fileId));
    
    // Display results
    console.log("📊 Comparison Results:\n");
    console.log(`   Files in Drive: ${driveFiles.length}`);
    console.log(`   Files in Index: ${ingested.files.length}`);
    console.log(`   Missing from Index: ${missingFromIndex.length}`);
    console.log(`   In Index but not in Drive: ${inIndexButNotInDrive.length}\n`);
    
    if (missingFromIndex.length > 0) {
        console.log("⚠️  Files in Drive but NOT in index:");
        missingFromIndex.forEach(f => {
            console.log(`   - ${f.name} (${f.mimeType})`);
        });
        console.log("");
    }
    
    if (inIndexButNotInDrive.length > 0) {
        console.log("⚠️  Files in index but NOT in Drive (may have been deleted):");
        inIndexButNotInDrive.forEach(f => {
            console.log(`   - ${f.filename} (${f.chunkCount} chunks)`);
        });
        console.log("");
    }
    
    if (missingFromIndex.length === 0 && inIndexButNotInDrive.length === 0) {
        console.log("✅ All Drive files are in the index!");
    }
    
    console.log("\n📄 Files successfully ingested:");
    ingested.files.forEach(f => {
        const driveFile = driveFileMap.get(f.fileId);
        console.log(`   ✅ ${f.filename} (${f.chunkCount} chunks)`);
    });
}

main().catch(console.error);

