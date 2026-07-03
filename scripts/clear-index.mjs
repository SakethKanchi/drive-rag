import dotenv from "dotenv";
import { execSync } from "child_process";

dotenv.config();

const { VECTORIZE_INDEX = "drive-index" } = process.env;

async function clearIndex() {
    console.log("🗑️  Clearing Vectorize index...");
    console.log("⚠️  Note: Cloudflare Vectorize doesn't support bulk delete of all vectors.");
    console.log("⚠️  The best approach is to delete and recreate the index.\n");
    
    try {
        console.log(`📋 Step 1: Deleting index "${VECTORIZE_INDEX}"...`);
        execSync(`npx wrangler vectorize delete ${VECTORIZE_INDEX} --force`, { 
            stdio: 'inherit',
            encoding: 'utf8'
        });
        console.log(`✅ Index "${VECTORIZE_INDEX}" deleted successfully.\n`);
        
        console.log(`📋 Step 2: Creating new index "${VECTORIZE_INDEX}"...`);
        execSync(`npx wrangler vectorize create ${VECTORIZE_INDEX} --dimensions=768 --metric=cosine`, { 
            stdio: 'inherit',
            encoding: 'utf8'
        });
        console.log(`✅ Index "${VECTORIZE_INDEX}" created successfully.\n`);
        
        console.log("🎉 Index cleared and recreated! You can now run the ingestion script.");
        console.log("   Run: node scripts/ingest.mjs");
    } catch (error) {
        console.error("❌ Error:", error.message);
        console.log("\n📋 Manual steps:");
        console.log(`   1. Delete index: npx wrangler vectorize delete ${VECTORIZE_INDEX} --force`);
        console.log(`   2. Create index: npx wrangler vectorize create ${VECTORIZE_INDEX} --dimensions=768 --metric=cosine`);
        console.log("\n   Or use the Cloudflare dashboard to delete and recreate the index.");
        process.exit(1);
    }
}

clearIndex().catch(console.error);

