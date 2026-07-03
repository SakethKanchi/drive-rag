import fs from "fs";
import dotenv from "dotenv";
import fetch from "node-fetch";
import axios from "axios";
import { google } from "googleapis";
import Cloudflare from "cloudflare";
import mammoth from "mammoth";
import * as XLSX from "xlsx";
import * as pdf from "pdf-parse";


dotenv.config();


// === Setup OAuth client ===
const creds = JSON.parse(fs.readFileSync("./secrets/drive-oauth.json", "utf8"));
const token = JSON.parse(fs.readFileSync("./secrets/token.json", "utf8"));
const conf = creds.installed || creds.web;
const { client_id, client_secret, redirect_uris } = conf;
const redirectUri = redirect_uris?.[0] || "http://localhost";

const auth = new google.auth.OAuth2(client_id, client_secret, redirectUri);
auth.setCredentials(token);
const drive = google.drive({ version: "v3", auth });

// === Cloudflare config ===
const { CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, VECTORIZE_INDEX, DRIVE_FOLDER_ID } = process.env;


// === Helper: Chunk text by ~800 words ===
function chunkText(text, maxWords = 800) {
    const words = text.split(/\s+/);
    const chunks = [];
    for (let i = 0; i < words.length; i += maxWords) {
        chunks.push(words.slice(i, i + maxWords).join(" "));
    }
    return chunks;
}

// === Helper: Call Workers AI to embed ===
// === Helper: Call Workers AI to embed ===
async function embedText(chunk) {
    const res = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/run/@cf/baai/bge-base-en-v1.5`,
        {
            method: "POST",
            headers: {
                "Authorization": `Bearer ${CLOUDFLARE_API_TOKEN}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({ text: [chunk] }),
        }
    );

    const data = await res.json();

    // 🔍 Log once to see the real shape
    console.log("🔍 Raw embed response keys:", Object.keys(data || {}));
    console.log("🔍 Raw embed response sample:", JSON.stringify(data).slice(0, 300));

    // ✅ Handle multiple formats
    const vector =
        data?.result?.data?.[0] || // old
        data?.data?.[0]?.embedding || // new
        data?.data?.[0] || // fallback
        [];

    if (!Array.isArray(vector) || vector.length !== 768) {
        throw new Error(`Invalid embedding vector length: ${vector.length || 0}`);
    }

    return vector;
}


// === Helper: Sanitize metadata preview ===
function sanitize(text) {
    // Normalize whitespace but DO NOT truncate; we want the full file content
    return text.replace(/\s+/g, " ");
}

// === Helper: Extract text from different file types ===
async function extractTextFromFile(buffer, mimeType, fileName, fileId = null) {
    try {
        // Handle Google Docs/Sheets - export to appropriate format first
        if (mimeType === "application/vnd.google-apps.document") {
            // Google Docs: export as DOCX
            if (!fileId) {
                throw new Error("fileId required for Google Docs export");
            }
            const drive = google.drive({ version: "v3", auth });
            const exportedFile = await drive.files.export(
                { fileId: fileId, mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
                { responseType: "arraybuffer" }
            );
            const result = await mammoth.extractRawText({ buffer: Buffer.from(exportedFile.data) });
            return result.value;
        } else if (mimeType === "application/vnd.google-apps.spreadsheet") {
            // Google Sheets: export as XLSX
            if (!fileId) {
                throw new Error("fileId required for Google Sheets export");
            }
            const drive = google.drive({ version: "v3", auth });
            const exportedFile = await drive.files.export(
                { fileId: fileId, mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
                { responseType: "arraybuffer" }
            );
            const workbook = XLSX.read(Buffer.from(exportedFile.data), { type: "buffer" });
            return extractTextFromExcel(workbook);
        } else if (mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
            mimeType === "application/msword") {
            // DOCX or DOC files
            const result = await mammoth.extractRawText({ buffer });
            return result.value;
        } else if (mimeType === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
            mimeType === "application/vnd.ms-excel") {
            // XLSX or XLS files
            const workbook = XLSX.read(buffer, { type: "buffer" });
            return extractTextFromExcel(workbook);
        } else if (mimeType === "application/pdf") {
            // PDF files
            const data = await pdf.default(buffer);
            return data.text;
        } else if (mimeType === "text/plain" || mimeType === "text/plain; charset=utf-8") {
            // Plain text files
            return buffer.toString("utf-8");
        } else {
            throw new Error(`Unsupported MIME type: ${mimeType}`);
        }
    } catch (error) {
        console.error(`❌ Error extracting text from ${mimeType}:`, error.message);
        throw error;
    }
}

// === Helper: Extract text from Excel workbook ===
function extractTextFromExcel(workbook) {
    const textParts = [];
    workbook.SheetNames.forEach((sheetName) => {
        const sheet = workbook.Sheets[sheetName];
        // Convert sheet to CSV-like text
        const csv = XLSX.utils.sheet_to_csv(sheet);
        textParts.push(`Sheet: ${sheetName}\n${csv}`);
    });
    return textParts.join("\n\n");
}

// === Helper: Insert embeddings into Vectorize ===
async function insertIntoVectorize(vectors) {
    const url = `https://api.cloudflare.com/client/v4/accounts/${process.env.CLOUDFLARE_ACCOUNT_ID}/vectorize/v2/indexes/${process.env.VECTORIZE_INDEX}/upsert`;

    // Sanitize metadata (ensure strings + size limit)
    const ndjson = vectors
        .map((v) => {
            const cleanMeta = {};
            for (const [k, val] of Object.entries(v.metadata || {})) {
                cleanMeta[k] = String(val); // keep full text
            }

            return JSON.stringify({
                id: v.id,
                values: v.values,
                metadata: cleanMeta,
            });
        })
        .join("\n");


    console.log("📦 Uploading", vectors.length, "vectors to Vectorize...");
    console.log("🧾 Payload preview before upload:\n", ndjson.slice(0, 500));

    // Log the first vector's full JSON to verify metadata format
    if (vectors.length > 0) {
        const firstVectorJson = JSON.stringify({
            id: vectors[0].id,
            values: vectors[0].values.slice(0, 5) + "...", // Just first few values
            metadata: vectors[0].metadata
        }, null, 2);
        console.log("🧾 First vector structure:", firstVectorJson);
        console.log("🧾 First vector metadata size:", JSON.stringify(vectors[0].metadata).length, "bytes");
    }


    try {
        const res = await fetch(url, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`,
                "Content-Type": "application/x-ndjson",
            },
            body: ndjson,
        });

        const data = await res.json();

        if (data.success) {
            console.log(`✅ Inserted ${vectors.length} vectors via REST API.`);

            // Check for metadata warnings or errors
            if (data.result) {
                console.log(`📋 Upsert response:`, JSON.stringify(data.result, null, 2));

                // Check if there are any errors or warnings about metadata
                if (data.result.errors && data.result.errors.length > 0) {
                    console.error("⚠️ Metadata errors:", JSON.stringify(data.result.errors, null, 2));
                }
                if (data.result.warnings && data.result.warnings.length > 0) {
                    console.warn("⚠️ Metadata warnings:", JSON.stringify(data.result.warnings, null, 2));
                }
            }
        } else {
            console.error("❌ Upsert failed:", JSON.stringify(data, null, 2));
            // Check if it's a metadata-related error
            if (data.errors) {
                console.error("❌ Errors:", JSON.stringify(data.errors, null, 2));
            }
        }
    } catch (err) {
        console.error("❌ Insert error:", err.message);
    }
}


// === Helper: Recursively collect all files in folder and subfolders ===
async function collectAllFiles(folderId, allFiles = []) {
    // Get files in current folder
    const filesRes = await drive.files.list({
        q: `'${folderId}' in parents and trashed = false`,
        fields: "files(id, name, mimeType)",
    });

    if (filesRes.data.files) {
        for (const item of filesRes.data.files) {
            // Check if it's a folder
            if (item.mimeType === "application/vnd.google-apps.folder") {
                // Recursively process subfolder
                await collectAllFiles(item.id, allFiles);
            } else {
                // It's a file, add it to the list
                allFiles.push(item);
            }
        }
    }

    return allFiles;
}

// === Main Ingestion ===
async function ingestDriveFiles() {
    // Collect all files recursively from folder and subfolders
    const allFiles = await collectAllFiles(DRIVE_FOLDER_ID);
    console.log(`📂 Found ${allFiles.length} files total (including subfolders)`);

    const supportedMimeTypes = [
        "text/plain",
        "text/plain; charset=utf-8",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document", // DOCX
        "application/msword", // DOC
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", // XLSX
        "application/vnd.ms-excel", // XLS
        "application/pdf",
        "application/vnd.google-apps.document", // Google Docs
        "application/vnd.google-apps.spreadsheet", // Google Sheets
    ];

    for (const file of allFiles) {
        console.log(`📄 Processing: ${file.name} (${file.mimeType})`);

        // Check if file type is supported
        if (!supportedMimeTypes.includes(file.mimeType)) {
            console.log(`⚠️ Skipping unsupported file type: ${file.mimeType}`);
            continue;
        }

        try {
            let textContent = "";
            let fileBuffer = null;

            // For Google Docs/Sheets, we need to export them first
            if (file.mimeType === "application/vnd.google-apps.document" ||
                file.mimeType === "application/vnd.google-apps.spreadsheet") {
                // Pass fileId for Google Apps files
                textContent = await extractTextFromFile(Buffer.alloc(0), file.mimeType, file.name, file.id);
            } else {
                // Download file as buffer
                const fileResponse = await drive.files.get(
                    { fileId: file.id, alt: "media" },
                    { responseType: "arraybuffer" }
                );
                fileBuffer = Buffer.from(fileResponse.data);

                // Extract text from the file
                textContent = await extractTextFromFile(fileBuffer, file.mimeType, file.name);
            }

            if (!textContent || textContent.trim().length === 0) {
                console.log(`⚠️ No text content extracted from ${file.name}`);
                continue;
            }

            // 🔎 Full file preview (exact text going in)
            console.log("\n================ FILE CONTENT START ================\n");
            console.log(`📄 ${file.name} (mime=${file.mimeType})`);
            console.log(textContent.slice(0, 500) + (textContent.length > 500 ? "..." : ""));
            console.log("\n================= FILE CONTENT END =================\n");

            const chunks = chunkText(textContent);
            console.log(`✂️  ${chunks.length} chunks created.`);

            if (chunks.length === 0) {
                console.log(`⚠️ No chunks created from ${file.name}, skipping...`);
                continue;
            }

            const vectors = [];
            for (let i = 0; i < chunks.length; i++) {
                const chunk = chunks[i];
                const embedding = await embedText(chunk);

                // Store metadata - ensure total size is under 1KB
                // Start with reduced preview size and truncate filename if needed
                let chunkPreview = sanitize(chunk).slice(0, 800); // Increase to 800 chars for more context
                let filename = file.name;

                // Truncate long filenames
                if (filename.length > 100) {
                    filename = filename.slice(0, 100);
                }

                // Build metadata and calculate size
                let metadata = {
                    filename: filename,
                    mimeType: file.mimeType,
                    chunkIndex: String(i),
                    preview: chunkPreview
                };

                // Calculate approximate metadata size (JSON stringified)
                let metaSize = JSON.stringify(metadata).length;

                // If still too large, further reduce preview
                if (metaSize > 1000) {
                    const overhead = metaSize - chunkPreview.length; // Size without preview
                    const maxPreview = Math.max(0, 1000 - overhead - 50); // 50 char buffer
                    chunkPreview = chunkPreview.slice(0, maxPreview);
                    metadata.preview = chunkPreview;
                    metaSize = JSON.stringify(metadata).length;
                }

                if (metaSize > 1000) {
                    console.warn(`⚠️ Metadata size (${metaSize} bytes) still exceeds 1KB limit for chunk ${i} of ${file.name}`);
                }

                vectors.push({
                    id: `${file.id}-${i}`,
                    values: embedding,
                    metadata: metadata
                });
            }

            if (vectors.length > 0) {
                console.log("🧾 Example vector payload (full preview):", {
                    id: vectors[0].id,
                    hasMetadata: !!vectors[0].metadata,
                    metadataKeys: Object.keys(vectors[0].metadata || {}),
                    previewSample: vectors[0].metadata?.preview?.slice(0, 80),
                    metadataSize: JSON.stringify(vectors[0].metadata).length
                });

                await insertIntoVectorize(vectors);

                // Test query to verify metadata is stored
                // Wait a moment for Vectorize to process the upsert
                if (vectors.length > 0) {
                    await new Promise(resolve => setTimeout(resolve, 5000)); // Wait 5 second

                    const testVector = vectors[0].values;
                    const testUrl = `https://api.cloudflare.com/client/v4/accounts/${process.env.CLOUDFLARE_ACCOUNT_ID}/vectorize/v2/indexes/${process.env.VECTORIZE_INDEX}/query`;
                    try {
                        const testRes = await fetch(testUrl, {
                            method: "POST",
                            headers: {
                                Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`,
                                "Content-Type": "application/json",
                            },
                            body: JSON.stringify({
                                vector: testVector,
                                topK: 1,
                                returnMetadata: "all",  // ✅ Use this
                            }),
                        });
                        const testData = await testRes.json();

                        // Log the full raw response to see what Vectorize actually returns
                        console.log("🔍 Raw verification query response:", JSON.stringify(testData, null, 2));

                        if (testData.success && testData.result?.matches?.[0]) {
                            const match = testData.result.matches[0];
                            console.log("🔍 Verification query result:", {
                                id: match.id,
                                score: match.score,
                                hasMetadata: !!match.metadata,
                                hasMetadataJson: !!match.metadata_json,
                                metadataKeys: Object.keys(match.metadata || {}),
                                metadataJsonKeys: Object.keys(match.metadata_json || {}),
                                allKeys: Object.keys(match), // See all available keys
                                metadata: match.metadata,
                                metadata_json: match.metadata_json,
                                fullMatch: match // Show the entire match object
                            });

                            if (!match.metadata && !match.metadata_json) {
                                console.warn("⚠️ WARNING: Metadata not found in query result! This may indicate metadata was not stored.");
                                console.warn("⚠️ The match object structure:", JSON.stringify(match, null, 2));
                            }
                        } else {
                            console.warn("⚠️ Could not verify metadata - query failed or no matches");
                            console.warn("⚠️ Response:", JSON.stringify(testData, null, 2));
                        }
                    } catch (e) {
                        console.warn("⚠️ Could not verify metadata:", e.message);
                        console.warn("⚠️ Error stack:", e.stack);
                    }
                }

                console.log(`✅ Stored ${vectors.length} chunks from ${file.name}\n`);
            }
        } catch (error) {
            console.error(`❌ Error processing ${file.name}:`, error.message);
            console.error(error.stack);
            continue; // Continue with next file
        }
    }
}

ingestDriveFiles().catch(console.error);
