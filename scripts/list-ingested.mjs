import dotenv from "dotenv";
import fetch from "node-fetch";

dotenv.config();

const { CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, VECTORIZE_INDEX } = process.env;

if (!CLOUDFLARE_ACCOUNT_ID || !CLOUDFLARE_API_TOKEN || !VECTORIZE_INDEX) {
    console.error("❌ Missing required environment variables");
    process.exit(1);
}

// Vectorize doesn't have a direct "list all" API, but we can query with a dummy vector
// to get some results and extract file information from metadata
async function listIngestedFiles() {
    console.log("📋 Querying Vectorize index to list ingested files...\n");
    
    // Create a dummy query vector (all zeros) to get some results
    // We'll use a large topK to try to get as many as possible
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

        // Extract unique files from chunk IDs (format: fileId-chunkIndex)
        // Note: Metadata is not available, so we can only show file IDs
        const fileMap = new Map();
        
        for (const match of matches) {
            const fileId = match.id ? match.id.split("-")[0] : null;
            
            if (fileId) {
                if (!fileMap.has(fileId)) {
                    fileMap.set(fileId, {
                        fileId: fileId,
                        chunkCount: 0,
                        chunkIds: []
                    });
                }
                fileMap.get(fileId).chunkCount++;
                fileMap.get(fileId).chunkIds.push(match.id);
            }
        }

        const files = Array.from(fileMap.values()).sort((a, b) => a.fileId.localeCompare(b.fileId));

        console.log(`✅ Found ${files.length} unique files with ${matches.length} total chunks:\n`);
        console.log(`⚠️  Note: Metadata is not available, so only file IDs are shown.`);
        console.log(`   This might indicate metadata wasn't stored during ingestion.\n`);
        
        for (const file of files) {
            console.log(`📄 File ID: ${file.fileId}`);
            console.log(`   Chunks: ${file.chunkCount}`);
            console.log(`   Sample chunk IDs: ${file.chunkIds.slice(0, 3).join(", ")}${file.chunkIds.length > 3 ? "..." : ""}`);
            console.log("");
        }

        console.log(`\n📊 Summary:`);
        console.log(`   Total files found: ${files.length}`);
        console.log(`   Total chunks found: ${matches.length}`);
        console.log(`\n⚠️  Note: Vectorize API limits queries to topK=100, so this may not show all files.`);
        console.log(`   If you have more than 100 chunks, some files may not be listed here.`);
        console.log(`\n💡 To see file names, you may need to re-run ingestion and verify metadata is being stored.`);
        
    } catch (error) {
        console.error("❌ Error:", error.message);
        if (error.message.includes("fetch")) {
            console.error("   Check your network connection and API credentials.");
        }
    }
}

listIngestedFiles().catch(console.error);

