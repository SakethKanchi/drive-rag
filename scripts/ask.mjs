import dotenv from "dotenv";
import readline from "readline";
import axios from "axios";

dotenv.config();

const DEFAULT_URL = process.env.WORKER_URL || "http://127.0.0.1:8787"; // dev by default

async function askWorker(question) {
    const url = `${DEFAULT_URL}`;
    const res = await axios.post(url, { query: question }, { headers: { "Content-Type": "application/json" } });
    return res.data;
}

async function main() {
    console.log("🧠 RAG CLI (Worker)");
    console.log(`Target: ${DEFAULT_URL}`);
    console.log("Type your question below. Type 'exit' to quit.\n");

    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const ask = (q) => new Promise((resolve) => rl.question(q, (ans) => resolve(ans)));

    while (true) {
        const question = await ask("❓ > ");
        if (question.trim().toLowerCase() === "exit") {
            rl.close();
            break;
        }

        try {
            const { answer, matches } = await askWorker(question);
            if (matches?.length) {
                console.log("\n📎 Context matches:");
                for (const m of matches) {
                    console.log(`- (${m.score?.toFixed?.(3) ?? m.score}) ${m.preview?.slice(0, 100) || "(no preview)"}`);
                }
            }
            console.log("\n💬", answer, "\n");
        } catch (err) {
            console.error("❌ Error:", err.response?.data || err.message);
        }
    }
}

main();
