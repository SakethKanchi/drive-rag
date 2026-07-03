import readline from "readline";
import axios from "axios";
import dotenv from "dotenv";
import fs from "fs";
import { google } from "googleapis";
import mammoth from "mammoth";
import * as XLSX from "xlsx";
import * as pdf from "pdf-parse";

dotenv.config();

// ---------- Google Drive client (for fallback context) ----------
function createDrive() {
    const creds = JSON.parse(fs.readFileSync("./secrets/drive-oauth.json", "utf8"));
    const token = JSON.parse(fs.readFileSync("./secrets/token.json", "utf8"));
    const conf = creds.installed || creds.web;
    const { client_id, client_secret, redirect_uris } = conf;
    const redirectUri = (redirect_uris && redirect_uris.length > 0) ? redirect_uris[0] : "http://localhost";
    const auth = new google.auth.OAuth2(client_id, client_secret, redirectUri);
    auth.setCredentials(token);
    return google.drive({ version: "v3", auth });
}
const drive = createDrive();

async function fetchDriveText(fileId) {
    try {
        // Get file metadata to determine MIME type
        const fileMeta = await drive.files.get({ fileId, fields: "name, mimeType" });
        const mimeType = fileMeta.data.mimeType;
        const fileName = fileMeta.data.name;

        // Handle Google Docs/Sheets - export to appropriate format first
        if (mimeType === "application/vnd.google-apps.document") {
            // Google Docs: export as DOCX
            const exportedFile = await drive.files.export(
                { fileId, mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
                { responseType: "arraybuffer" }
            );
            const result = await mammoth.extractRawText({ buffer: Buffer.from(exportedFile.data) });
            return result.value;
        } else if (mimeType === "application/vnd.google-apps.spreadsheet") {
            // Google Sheets: export as XLSX
            const exportedFile = await drive.files.export(
                { fileId, mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
                { responseType: "arraybuffer" }
            );
            const workbook = XLSX.read(Buffer.from(exportedFile.data), { type: "buffer" });
            return extractTextFromExcel(workbook);
        } else if (mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
            mimeType === "application/msword") {
            // DOCX or DOC files
            const res = await drive.files.get({ fileId, alt: "media" }, { responseType: "arraybuffer" });
            const result = await mammoth.extractRawText({ buffer: Buffer.from(res.data) });
            return result.value;
        } else if (mimeType === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" ||
            mimeType === "application/vnd.ms-excel") {
            // XLSX or XLS files
            const res = await drive.files.get({ fileId, alt: "media" }, { responseType: "arraybuffer" });
            const workbook = XLSX.read(Buffer.from(res.data), { type: "buffer" });
            return extractTextFromExcel(workbook);
        } else if (mimeType === "application/pdf") {
            // PDF files
            const res = await drive.files.get({ fileId, alt: "media" }, { responseType: "arraybuffer" });
            const data = await pdf.default(Buffer.from(res.data));
            return data.text;
        } else if (mimeType === "text/plain" || mimeType === "text/plain; charset=utf-8") {
            // Plain text files
            const res = await drive.files.get({ fileId, alt: "media" }, { responseType: "text" });
            return typeof res.data === "string" ? res.data : JSON.stringify(res.data);
        } else {
            // Fallback: try to get as text
            const res = await drive.files.get({ fileId, alt: "media" }, { responseType: "text" });
            return typeof res.data === "string" ? res.data : JSON.stringify(res.data);
        }
    } catch (error) {
        console.error(`Error fetching text from file ${fileId}:`, error.message);
        return "";
    }
}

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

async function fetchDriveName(fileId) {
    const res = await drive.files.get({ fileId, fields: "name" });
    return res.data?.name || fileId;
}

function tokenize(text) {
    return (text || "")
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, " ")
        .split(/\s+/)
        .filter(Boolean);
}

function overlapScore(aTokens, bTokens) {
    const a = new Set(aTokens);
    let score = 0;
    for (const t of bTokens) if (a.has(t)) score++;
    return score;
}

async function pickDriveFileByFilenameOverlap(question) {
    try {
        const res = await drive.files.list({
            q: `'${process.env.DRIVE_FOLDER_ID}' in parents and trashed = false`,
            fields: "files(id,name,mimeType,modifiedTime)",
        });
        const files = res.data.files || [];
        const qTokens = tokenize(question);
        let best = null;
        for (const f of files) {
            const nameTokens = tokenize(f.name || "");
            const score = overlapScore(new Set(qTokens), nameTokens);
            if (!best || score > best.score || (score === best.score && new Date(f.modifiedTime) > new Date(best.modifiedTime))) {
                best = { id: f.id, name: f.name, modifiedTime: f.modifiedTime, score };
            }
        }
        return best && best.score > 0 ? best : null;
    } catch {
        return null;
    }
}

async function findDriveFileByTopic(topics) {
    if (!topics.length) return null;
    try {
        const res = await drive.files.list({
            q: `'${process.env.DRIVE_FOLDER_ID}' in parents and trashed = false`,
            fields: "files(id,name,mimeType,modifiedTime)",
        });
        const files = res.data.files || [];
        const rx = new RegExp(topics.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "i");
        const matches = files.filter(f => rx.test(f.name || ""));
        if (!matches.length) return null;
        // pick most recently modified among matches
        matches.sort((a, b) => new Date(b.modifiedTime) - new Date(a.modifiedTime));
        return matches[0];
    } catch {
        return null;
    }
}

// ---------- UTIL: Get embedding ----------
async function embedText(text) {
    const url = `https://api.cloudflare.com/client/v4/accounts/${process.env.CLOUDFLARE_ACCOUNT_ID}/ai/run/@cf/baai/bge-base-en-v1.5`;
    const res = await axios.post(
        url,
        { text },
        {
            headers: {
                Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`,
                "Content-Type": "application/json",
            },
        }
    );
    return res.data.result.data[0];
}

// ---------- UTIL: Query your index ----------
async function queryVectorize(vector) {
    const url = `https://api.cloudflare.com/client/v4/accounts/${process.env.CLOUDFLARE_ACCOUNT_ID}/vectorize/v2/indexes/${process.env.VECTORIZE_INDEX}/query`;

    const res = await axios.post(
        url,
        {
            vector,
            topK: 10, // Get more results for better diversity across files
            includeMetadata: true,
        },
        {
            headers: {
                Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`,
                "Content-Type": "application/json",
            },
        }
    );

    if (!res.data.success) {
        console.error("❌ Error response:", res.data);
        return [];
    }

    // 🔎 Dump raw result shape once for debugging
    console.log("\n🔎 Raw Vectorize result:\n", JSON.stringify(res.data.result, null, 2));

    // ✅ Support both shapes: result.matches[] or result[]
    const rawMatches = Array.isArray(res.data.result?.matches)
        ? res.data.result.matches
        : Array.isArray(res.data.result)
            ? res.data.result
            : [];

    // ✅ Return matches with readable metadata; support metadata_json or metadata
    return rawMatches.map(m => ({
        id: m.id,
        score: m.score,
        preview: m.metadata?.preview || m.metadata_json?.preview || "(no preview)",
        metadata: m.metadata || m.metadata_json || {},
    }));
}



// ---------- UTIL: Summarize or answer with AI ----------
async function summarizeWithAI(context, question) {
    const url = `https://api.cloudflare.com/client/v4/accounts/${process.env.CLOUDFLARE_ACCOUNT_ID}/ai/run/@cf/meta/llama-3-8b-instruct`;

    // Limit context size to avoid token limits (roughly 8000 chars = ~2000 tokens)
    const maxContextLength = 8000;
    const truncatedContext = context.length > maxContextLength
        ? context.slice(0, maxContextLength) + "\n\n[Context truncated...]"
        : context;

    const prompt = `Use the following context from company documents to answer the question as clearly as possible.\n\nContext:\n${truncatedContext}\n\nQuestion: ${question}`;

    try {
        const res = await axios.post(
            url,
            { messages: [{ role: "user", content: prompt }] },
            {
                headers: {
                    Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`,
                    "Content-Type": "application/json",
                },
            }
        );

        // Handle different possible response structures
        const response = res.data?.result?.response
            || res.data?.response
            || res.data?.result?.data?.response
            || res.data?.data?.response
            || "";

        if (!response) {
            console.error("⚠️ Empty response from AI. Full response:", JSON.stringify(res.data, null, 2));
            return "I apologize, but I didn't receive a valid response from the AI model.";
        }

        return response;
    } catch (error) {
        console.error("❌ Error calling AI:", error.response?.data || error.message);
        throw error;
    }
}

// ---------- MAIN LOOP ----------
async function main() {
    console.log("🧠 RAG CLI (Drive Edition)");
    console.log("Type your question below. Type 'exit' to quit.\n");

    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
    });

    const ask = (q) =>
        new Promise((resolve) => rl.question(q, (ans) => resolve(ans)));

    while (true) {
        const question = await ask("❓ > ");

        if (question.trim().toLowerCase() === "exit") {
            rl.close();
            break;
        }

        try {
            console.log("🔹 Embedding question...");
            const vector = await embedText(question);

            console.log("🔹 Querying Vectorize...");
            const matches = await queryVectorize(vector);

            console.log("🔹 Matches returned:", matches.map(m => ({
                id: m.id,
                score: m.score,
                preview: m.preview.slice(0, 80),
                hasContent: !!(m.metadata?.content || m.metadata?.preview),
            })));

            if (matches.length === 0) {
                console.log("⚠️ No matches found. Try rephrasing your question.");
                continue;
            }

            // Build context from top vector matches
            // For best results, fetch full file content when metadata is insufficient
            const contextParts = [];
            const fileCache = new Map(); // Cache full file content to avoid repeated fetches

            for (const m of matches) {
                // Extract file ID from chunk ID (format: fileId-chunkIndex)
                let fileId = "";
                let chunkIndex = null;
                if (m.id) {
                    const idx = m.id.lastIndexOf("-");
                    if (idx > 0) {
                        fileId = m.id.slice(0, idx);
                        chunkIndex = parseInt(m.id.slice(idx + 1), 10);
                    }
                }

                if (!fileId) continue;

                // Get file name
                let fileName = fileCache.get(fileId)?.name || "";
                if (!fileName) {
                    try {
                        fileName = await fetchDriveName(fileId);
                        fileCache.set(fileId, { name: fileName });
                    } catch {
                        fileName = fileId;
                    }
                }

                // Try to get chunk content from metadata first
                let chunkText = m.metadata?.content || m.metadata?.preview || "";

                // If metadata content is missing or seems truncated, fetch full file
                if (!chunkText || chunkText.length < 100) {
                    try {
                        if (!fileCache.has(fileId) || !fileCache.get(fileId).content) {
                            const fullContent = await fetchDriveText(fileId);
                            fileCache.set(fileId, {
                                ...fileCache.get(fileId),
                                content: fullContent,
                                name: fileName
                            });
                        }

                        const fullContent = fileCache.get(fileId).content;
                        // For text files, use full content; for others, try to extract relevant portion
                        if (fullContent) {
                            // If we have chunk index and it's a simple structure, try to get that chunk
                            // Otherwise, use full content (it's usually manageable for most files)
                            chunkText = fullContent;
                        }
                    } catch (err) {
                        console.error(`⚠️ Could not fetch full content for ${fileName}:`, err.message);
                        // Fall back to metadata if available
                        if (!chunkText) continue;
                    }
                }

                if (chunkText && chunkText.trim().length > 0) {
                    contextParts.push({
                        text: chunkText,
                        score: m.score,
                        fileName: fileName,
                        chunkId: m.id,
                        fileId: fileId
                    });
                }
            }

            // Combine top matches by score, ensuring diversity across files
            // Prioritize highest scoring matches, but allow more from top files
            const sortedParts = contextParts.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
            const selectedParts = [];
            const fileCounts = new Map();
            const fileScores = new Map(); // Track max score per file
            const maxChunks = 10;

            // First pass: identify top-scoring files
            for (const part of sortedParts) {
                const currentMax = fileScores.get(part.fileName) || 0;
                if ((part.score ?? 0) > currentMax) {
                    fileScores.set(part.fileName, part.score ?? 0);
                }
            }

            // Second pass: select chunks, prioritizing high-scoring files but ensuring diversity
            for (const part of sortedParts) {
                if (selectedParts.length >= maxChunks) break;

                const count = fileCounts.get(part.fileName) || 0;
                const maxScore = fileScores.get(part.fileName) || 0;

                // Top-scoring file gets up to 4 chunks, others get up to 2
                const maxPerFile = maxScore >= 0.7 ? 4 : 2;

                if (count < maxPerFile) {
                    selectedParts.push(part);
                    fileCounts.set(part.fileName, count + 1);
                }
            }

            // If we still have space, fill with remaining top matches
            if (selectedParts.length < maxChunks) {
                const selectedIds = new Set(selectedParts.map(p => p.chunkId));
                for (const part of sortedParts) {
                    if (selectedParts.length >= maxChunks) break;
                    if (!selectedIds.has(part.chunkId)) {
                        selectedParts.push(part);
                        selectedIds.add(part.chunkId);
                    }
                }
            }

            const context = selectedParts
                .map((part) => `[Source: ${part.fileName}, Relevance: ${(part.score ?? 0).toFixed(3)}]\n${part.text}`)
                .join("\n\n---\n\n");

            // Log which files are being used
            const selectedUniqueFiles = new Set(selectedParts.map(p => p.fileName));
            if (selectedUniqueFiles.size > 0) {
                console.log(`\n📄 Using context from ${selectedParts.length} chunks across ${selectedUniqueFiles.size} file(s):`);
                Array.from(selectedUniqueFiles).forEach(file => console.log(`   - ${file}`));
            }

            if (!context || context.trim().length === 0) {
                console.log("⚠️ No context available to generate answer from.\n");
                continue;
            }

            console.log("🔹 Generating answer...");
            console.log(`📊 Context length: ${context.length} characters\n`);

            try {
                const answer = await summarizeWithAI(context, question);

                if (!answer || answer.trim().length === 0) {
                    console.log("⚠️ Received empty answer from AI model.\n");
                } else {
                    console.log(`💬 ${answer}\n`);
                }
            } catch (err) {
                console.error("❌ Error generating answer:", err.message);
                if (err.response?.data) {
                    console.error("API Error details:", JSON.stringify(err.response.data, null, 2));
                }
            }
        } catch (err) {
            console.error("❌ Error:", err.response?.data || err.message);
        }
    }
}

main();
