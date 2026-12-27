import { createDrive } from "./shared.mjs";

const drive = createDrive();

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
