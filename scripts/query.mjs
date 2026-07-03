import dotenv from "dotenv";
import fetch from "node-fetch";
import readline from "readline";

dotenv.config();

const { CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, VECTORIZE_INDEX } = process.env;

async function embedText(query) {
    const embedUrl = `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/run/@cf/baai/bge-base-en-v1.5`;
    const res = await fetch(embedUrl, {
        method: "POST",
        headers: {
            "Authorization": `Bearer ${CLOUDFLARE_API_TOKEN}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ text: [query] }),
    });
    const data = await res.json();
    return data.result.data[0];
}

async function queryVectorize(vector) {
    const url = `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/vectorize/v2/indexes/${VECTORIZE_INDEX}/query`;

    const body = JSON.stringify({
        vector,
        topK: 3,
        includeMetadata: true,
    });

    const res = await fetch(url, {
        method: "POST",
        headers: {
            "Authorization": `Bearer ${CLOUDFLARE_API_TOKEN}`,
            "Content-Type": "application/json",
        },
        body,
    });

    const data = await res.json();

    if (!data.success) {
        console.error("❌ Error response:", JSON.stringify(data, null, 2));
        return [];
    }

    // ✅ print raw result to verify metadata exists
    console.log("🔹 Raw query result:\n", JSON.stringify(data.result, null, 2));

    return data.result.map((match) => ({
        id: match.id,
        score: match.score,
        preview: match.metadata?.preview || "(no preview)",
    }));
}

async function run() {
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
    });

    console.log("🧠 RAG CLI (Drive Edition)");
    console.log("Type your question below. Type 'exit' to quit.\n");

    for await (const line of rl) {
        const question = line.trim();
        if (question.toLowerCase() === "exit") break;

        console.log("🔹 Embedding question...");
        const vector = await embedText(question);

        console.log("🔹 Querying Vectorize...");
        const matches = await queryVectorize(vector);

        // console.log("🔹 Matches returned:", matches);

        console.log("🔹 Matches returned:", data.result.map(v => ({
            id: v.id,
            score: v.score,
            preview: v.metadata?.preview || "(no preview)",
        })));

        // 🧩 Build a readable context string from metadata
        const context = matches
            .map((m) => m.preview)
            .filter((p) => p && p !== "(no preview)")
            .join("\n\n");

        if (!context) {
            console.log("\n💬 No meaningful context found in Drive docs.\n");
            continue;
        }

        // Generate a concise AI answer
        const aiRes = await fetch(
            `https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/run/@cf/meta/llama-3.1-8b-instruct`,
            {
                method: "POST",
                headers: {
                    "Authorization": `Bearer ${CLOUDFLARE_API_TOKEN}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({
                    messages: [
                        { role: "system", content: "You are an AI assistant that summarizes company meeting notes." },
                        {
                            role: "user",
                            content: `Context:\n${context}\n\nQuestion: ${question}\nAnswer clearly and concisely.`,
                        },
                    ],
                }),
            }
        );

        const aiData = await aiRes.json();
        console.log("\n💬", aiData.result?.response || "No answer generated.");
        console.log("\n❓ > ");
    }

    rl.close();
}

run();
