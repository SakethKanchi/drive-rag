import dotenv from "dotenv";
import fetch from "node-fetch";

dotenv.config();

const { CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, VECTORIZE_INDEX } = process.env;

if (!CLOUDFLARE_ACCOUNT_ID || !CLOUDFLARE_API_TOKEN || !VECTORIZE_INDEX) {
    console.error("❌ Missing required environment variables");
    process.exit(1);
}

// Query Vectorize to get all files and filter for meeting files
async function listMeetingFiles() {
    console.log("📋 Querying Vectorize index to find all meeting files...\n");
    
    // Create a dummy query vector (all zeros) to get results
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
                topK: 100, // Maximum allowed by Vectorize API
                includeMetadata: true,
            }),
        });

        const data = await res.json();

        if (!data.success) {
            if (data.errors?.[0]?.code === 40027) {
                console.error("❌ Error: Index has been deleted!");
                console.log("   Run: npx wrangler vectorize create drive-index --dimensions=768 --metric=cosine");
                return;
            }
            console.error("❌ Error querying index:", JSON.stringify(data, null, 2));
            return;
        }

        const matches = data.result?.matches || [];
        
        if (matches.length === 0) {
            console.log("⚠️  No vectors found in the index. The index might be empty.");
            return;
        }

        console.log(`✅ Found ${matches.length} total chunks in index\n`);

        // Extract unique files and filter for meeting files
        const fileMap = new Map();
        
        for (const match of matches) {
            const metadata = match.metadata || match.metadata_json || {};
            const filename = metadata.filename || "";
            const fileId = match.id ? match.id.split("-")[0] : null;
            
            // Debug: log first few matches to see metadata structure
            if (matches.indexOf(match) < 3) {
                console.log(`\n🔍 Sample match ${matches.indexOf(match) + 1}:`);
                console.log(`   ID: ${match.id}`);
                console.log(`   Has metadata: ${!!match.metadata}`);
                console.log(`   Has metadata_json: ${!!match.metadata_json}`);
                console.log(`   Metadata keys: ${Object.keys(metadata).join(", ")}`);
                console.log(`   Filename from metadata: "${filename}"`);
                console.log(`   Full metadata:`, JSON.stringify(metadata, null, 2));
            }
            
            if (fileId) {
                if (!fileMap.has(fileId)) {
                    fileMap.set(fileId, {
                        fileId: fileId,
                        filename: filename,
                        chunkCount: 0,
                        chunkIds: [],
                        isMeetingFile: filename.toLowerCase().includes("meeting")
                    });
                }
                fileMap.get(fileId).chunkCount++;
                fileMap.get(fileId).chunkIds.push(match.id);
            }
        }

        const allFiles = Array.from(fileMap.values());
        const meetingFiles = allFiles.filter(f => f.isMeetingFile);
        const nonMeetingFiles = allFiles.filter(f => !f.isMeetingFile);

        console.log("📊 Summary:");
        console.log(`   Total files in index: ${allFiles.length}`);
        console.log(`   Meeting files: ${meetingFiles.length}`);
        console.log(`   Non-meeting files: ${nonMeetingFiles.length}\n`);

        if (meetingFiles.length > 0) {
            console.log("📄 Meeting files found in Vectorize:");
            meetingFiles.forEach(f => {
                console.log(`   ✓ ${f.filename || f.fileId} (${f.chunkCount} chunks)`);
            });
            console.log("");
        } else {
            console.log("⚠️  No meeting files found in Vectorize index!");
            console.log("   Make sure your files have 'meeting' in their filename.\n");
        }

        if (nonMeetingFiles.length > 0 && meetingFiles.length > 0) {
            console.log("📄 Non-meeting files (for reference):");
            nonMeetingFiles.slice(0, 10).forEach(f => {
                console.log(`   - ${f.filename || f.fileId} (${f.chunkCount} chunks)`);
            });
            if (nonMeetingFiles.length > 10) {
                console.log(`   ... and ${nonMeetingFiles.length - 10} more`);
            }
            console.log("");
        }

        // Check if we got all results (if we got exactly 100, there might be more)
        if (matches.length === 100) {
            console.log("⚠️  Note: Vectorize returned exactly 100 results (the maximum).");
            console.log("   There might be more files in the index that weren't returned.\n");
        }

    } catch (error) {
        console.error("❌ Error:", error.message);
        console.error(error.stack);
    }
}

listMeetingFiles();

