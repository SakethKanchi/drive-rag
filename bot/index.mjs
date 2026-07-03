import dotenv from "dotenv";
import axios from "axios";
import fs from "fs";
import { google } from "googleapis";
import mammoth from "mammoth";
import * as XLSX from "xlsx";
import * as pdf from "pdf-parse";
import { Client, GatewayIntentBits, Partials, Events, SlashCommandBuilder, Collection, MessageFlags } from "discord.js";

// Load environment variables (optional if already loaded elsewhere)
dotenv.config();

const DISCORD_TOKEN = process.env.DISCORD_TOKEN;

if (!DISCORD_TOKEN) {
	console.error("DISCORD_TOKEN is required. Set it in your environment.");
	process.exit(1);
}

const client = new Client({
	intents: [GatewayIntentBits.Guilds],
	partials: [Partials.Channel]
});

// Define commands locally for help and diagnostics (not for registration)
const commands = new Collection();
commands.set(
	"ask",
	new SlashCommandBuilder()
		.setName("ask")
		.setDescription("Ask the RAG worker a question")
		.addStringOption((opt) =>
			opt.setName("question").setDescription("Your question").setRequired(true)
		)
		.addBooleanOption((opt) =>
			opt.setName("ephemeral").setDescription("Show answer only to you (default true)")
		)
);

// Embed text using Cloudflare AI (same as cli.js)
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

// Query Worker endpoint (which uses Vectorize binding API)
async function queryWorkerEndpoint(question) {
	const workerUrl = process.env.WORKER_URL || "http://127.0.0.1:8787";

	try {
		const res = await axios.post(
			workerUrl,
			{ query: question },
			{
				headers: {
					"Content-Type": "application/json",
				},
			}
		);

		if (res.data.error) {
			console.error("[Bot] Worker error:", res.data.error);
			return { matches: [], answer: res.data.error };
		}

		// Worker returns { answer, matches: [{ id, score, preview, metadata }] }
		return {
			matches: res.data.matches || [],
			answer: res.data.answer || ""
		};
	} catch (error) {
		console.error("[Bot] Error calling worker:", error.message);
		return { matches: [], answer: "Error calling worker endpoint" };
	}
}

// -------- Google Drive helpers (mirrors scripts/cli.js) --------
function createDrive() {
	try {
		const creds = JSON.parse(fs.readFileSync("./secrets/drive-oauth.json", "utf8"));
		const token = JSON.parse(fs.readFileSync("./secrets/token.json", "utf8"));
		const conf = creds.installed || creds.web;
		const { client_id, client_secret, redirect_uris } = conf;
		const redirectUri = (redirect_uris && redirect_uris.length > 0) ? redirect_uris[0] : "http://localhost";
		const auth = new google.auth.OAuth2(client_id, client_secret, redirectUri);
		auth.setCredentials(token);
		return google.drive({ version: "v3", auth });
	} catch (err) {
		console.error("[Bot] Failed to init Google Drive client:", err.message);
		return null;
	}
}

const drive = createDrive();

async function fetchDriveName(fileId) {
	if (!drive) return fileId;
	try {
		const res = await drive.files.get({ fileId, fields: "name" });
		return res.data?.name || fileId;
	} catch {
		return fileId;
	}
}

// Get folder path for a file by traversing up the folder tree
async function fetchDriveFolderPath(fileId, rootFolderId) {
	if (!drive) return "";
	try {
		const path = [];
		let currentId = fileId;
		const visited = new Set(); // Prevent infinite loops

		while (currentId && currentId !== rootFolderId && !visited.has(currentId)) {
			visited.add(currentId);
			const fileRes = await drive.files.get({
				fileId: currentId,
				fields: "id, name, parents"
			});

			if (!fileRes.data) break;

			const parents = fileRes.data.parents || [];
			if (parents.length === 0) break;

			const parentId = parents[0];
			if (parentId === rootFolderId) break;

			// Get parent folder name
			try {
				const parentRes = await drive.files.get({ fileId: parentId, fields: "name, mimeType" });
				if (parentRes.data?.mimeType === "application/vnd.google-apps.folder") {
					path.unshift(parentRes.data.name); // Add to beginning
				}
			} catch {
				break;
			}

			currentId = parentId;
		}

		return path.join("/");
	} catch (error) {
		console.error(`[Bot] Error getting folder path for ${fileId}:`, error.message);
		return "";
	}
}


async function fetchDriveText(fileId) {
	if (!drive) return "";
	try {
		const fileMeta = await drive.files.get({ fileId, fields: "name, mimeType" });
		const mimeType = fileMeta.data.mimeType;

		if (mimeType === "application/vnd.google-apps.document") {
			const exportedFile = await drive.files.export(
				{ fileId, mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
				{ responseType: "arraybuffer" }
			);
			const result = await mammoth.extractRawText({ buffer: Buffer.from(exportedFile.data) });
			return result.value;
		} else if (mimeType === "application/vnd.google-apps.spreadsheet") {
			const exportedFile = await drive.files.export(
				{ fileId, mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
				{ responseType: "arraybuffer" }
			);
			const workbook = XLSX.read(Buffer.from(exportedFile.data), { type: "buffer" });
			const sheets = [];
			workbook.SheetNames.forEach((sheetName) => {
				const sheet = workbook.Sheets[sheetName];
				const csv = XLSX.utils.sheet_to_csv(sheet);
				sheets.push(`Sheet: ${sheetName}\n${csv}`);
			});
			return sheets.join("\n\n");
		} else if (mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" || mimeType === "application/msword") {
			const res = await drive.files.get({ fileId, alt: "media" }, { responseType: "arraybuffer" });
			const result = await mammoth.extractRawText({ buffer: Buffer.from(res.data) });
			return result.value;
		} else if (mimeType === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" || mimeType === "application/vnd.ms-excel") {
			const res = await drive.files.get({ fileId, alt: "media" }, { responseType: "arraybuffer" });
			const workbook = XLSX.read(Buffer.from(res.data), { type: "buffer" });
			const sheets = [];
			workbook.SheetNames.forEach((sheetName) => {
				const sheet = workbook.Sheets[sheetName];
				const csv = XLSX.utils.sheet_to_csv(sheet);
				sheets.push(`Sheet: ${sheetName}\n${csv}`);
			});
			return sheets.join("\n\n");
		} else if (mimeType === "application/pdf") {
			const res = await drive.files.get({ fileId, alt: "media" }, { responseType: "arraybuffer" });
			const data = await pdf.default(Buffer.from(res.data));
			return data.text;
		} else {
			const res = await drive.files.get({ fileId, alt: "media" }, { responseType: "text" });
			return typeof res.data === "string" ? res.data : JSON.stringify(res.data);
		}
	} catch (error) {
		console.error(`[Bot] Error fetching text from file ${fileId}:`, error.message);
		return "";
	}
}

// Generate answer with AI (same as cli.js)
async function summarizeWithAI(context, question) {
	const url = `https://api.cloudflare.com/client/v4/accounts/${process.env.CLOUDFLARE_ACCOUNT_ID}/ai/run/@cf/meta/llama-3-8b-instruct`;
	// Increase context size limit to allow more information
	const maxContextLength = 6000; // Increased from 3000
	const truncatedContext = context.length > maxContextLength
		? context.slice(0, maxContextLength) + "\n\n[Context truncated...]"
		: context;

	// Improved prompt with better instructions
	const prompt = `You are a helpful assistant that answers questions based on meeting notes and documents. 

Context from documents:
${truncatedContext}

Question: ${question}

Instructions:
- Answer the question directly using information from the context above
- If the context contains meeting information, use it to answer
- If asking about "most recent" or "latest", look for dates or chronological information in the context
- Be specific and cite which document the information came from if relevant
- If the information is not in the context, say so clearly
- Do not start with phrases like "Based on the provided context" - just answer directly`;

	try {
		const res = await axios.post(
			url,
			{ messages: [{ role: "user", content: prompt }] },
			{
				headers: {
					Authorization: `Bearer ${process.env.CLOUDFLARE_API_TOKEN}`,
					"Content-Type": "application/json",
				},
				timeout: 30000,
			}
		);

		const response = res.data?.result?.response
			|| res.data?.response
			|| res.data?.result?.data?.response
			|| res.data?.data?.response
			|| "";

		if (!response) {
			console.error("[Bot] Empty response from AI. Full response:", JSON.stringify(res.data, null, 2));
			return "I apologize, but I didn't receive a valid response from the AI model.";
		}

		return response.trim();
	} catch (error) {
		console.error("[Bot] Error calling AI:", error.response?.data || error.message);
		throw error;
	}
}

// Main query function - calls Worker endpoint
async function queryWorker(question) {
	console.log(`[Bot] Processing question: "${question}"`);

	console.log(`[Bot] Calling Worker endpoint...`);
	const result = await queryWorkerEndpoint(question);

	// ✅ USE WORKER'S ANSWER DIRECTLY if it exists and is valid
	if (result.answer && result.answer.trim() && result.answer !== "(no response)") {
		// Filter matches if question mentions a specific file
		const lowerQuestion = question.toLowerCase();
		const hasMeeting = lowerQuestion.includes("meeting") || lowerQuestion.includes("meetings");
		const hasWebsite = lowerQuestion.includes("website");

		let filteredMatches = result.matches || [];

		// If asking about "website meeting", filter to only Website_meetings file
		if (hasWebsite && hasMeeting && filteredMatches.length > 0) {
			filteredMatches = filteredMatches.filter(m => {
				const filename = m.metadata?.filename || "";
				return filename.toLowerCase().includes("website") &&
					filename.toLowerCase().includes("meeting");
			});

			if (filteredMatches.length > 0) {
				console.log(`[Bot] Filtered to ${filteredMatches.length} matches from Website_meetings file`);
			}
		}
		// If just asking about "meeting", use only top file
		else if (hasMeeting && filteredMatches.length > 0) {
			// Group by file and get top file
			const matchesByFile = new Map();
			for (const m of filteredMatches) {
				const filename = m.metadata?.filename || "unknown";
				if (!matchesByFile.has(filename)) {
					matchesByFile.set(filename, []);
				}
				matchesByFile.get(filename).push(m);
			}

			// Find file with highest score
			let topFile = null;
			let topScore = -1;
			for (const [filename, fileMatches] of matchesByFile.entries()) {
				const maxScore = Math.max(...fileMatches.map(m => m.score || 0));
				if (maxScore > topScore) {
					topScore = maxScore;
					topFile = filename;
				}
			}

			if (topFile) {
				filteredMatches = matchesByFile.get(topFile);
				console.log(`[Bot] Filtered to top file: ${topFile} (${filteredMatches.length} chunks)`);
			}
		}

		console.log(`[Bot] Using worker's answer directly (fast path)`);

		// Extract file names from filtered matches
		const uniqueFiles = [];
		const fileNames = new Set();
		for (const m of filteredMatches) {
			if (m.metadata?.filename) {
				fileNames.add(m.metadata.filename);
			}
		}
		uniqueFiles.push(...Array.from(fileNames));

		return {
			answer: result.answer,
			references: uniqueFiles,
			matches: filteredMatches
		};
	}

	// Fallback: if worker didn't provide answer, build context from matches
	// But use metadata, don't fetch from Drive!
	if (!result.matches || result.matches.length === 0) {
		return {
			answer: result.answer || "⚠️ No matches found. Try rephrasing your question.",
			matches: []
		};
	}

	let matches = result.matches;

	// Debug: Log first match to see if metadata is returned from Worker
	if (matches.length > 0) {
		const sample = matches[0];
		console.log(`[Bot] Sample match from Worker:`, {
			id: sample.id,
			hasMetadata: !!sample.metadata,
			metadataKeys: Object.keys(sample.metadata || {}),
			allKeys: Object.keys(sample)
		});
	}

	// ✅ Build context ONLY from metadata - NO Drive API calls!
	const contextParts = [];

	for (const m of matches) {
		// Get filename from metadata
		const fileName = m.metadata?.filename || m.metadata_json?.filename || "Unknown";

		// Get chunk text from metadata preview
		const chunkText = m.metadata?.preview ||
			m.metadata_json?.preview ||
			m.preview ||
			"";

		if (chunkText && chunkText.trim().length > 0) {
			contextParts.push({
				text: chunkText,
				score: m.score || 0,
				fileName,
				chunkId: m.id
			});
		}
	}

	if (contextParts.length === 0) {
		return {
			answer: "⚠️ No context available to generate answer from.",
			matches: []
		};
	}

	// Sort by score and take top chunks
	const sortedParts = contextParts.sort((a, b) => b.score - a.score);
	const selectedParts = sortedParts.slice(0, 10); // Top 10 chunks

	const context = selectedParts
		.map((p) => `[Source: ${p.fileName}, Relevance: ${p.score.toFixed(3)}]\n${p.text}`)
		.join("\n\n---\n\n");

	console.log(`[Bot] Context size: ${context.length} chars, ${selectedParts.length} chunks`);
	console.log(`[Bot] Generating answer with AI...`);
	const answer = await summarizeWithAI(context, question);

	const uniqueFiles = [...new Set(selectedParts.map(p => p.fileName))];

	return {
		answer: answer,
		references: uniqueFiles,
		matches: matches.map(m => ({
			id: m.id,
			score: m.score,
			preview: m.preview,
		}))
	};
}

async function formatAnswer(answer, references) {
	let content = answer || "(no answer)";
	if (typeof content !== "string") {
		try {
			content = JSON.stringify(content, null, 2);
		} catch (_) {
			content = String(content);
		}
	}

	// Remove common prefixes if they exist
	content = content.replace(/^(Based on the provided context,?|According to the (provided )?context,?|According to the information,?)\s*/i, "").trim();

	// Add references if available (as bullet points)
	if (references && references.length > 0) {
		const refBullets = references.map(ref => `• ${ref}`).join("\n");
		const refText = `\n\n📄 Sources:\n${refBullets}`;
		content += refText;
	}

	// Discord message limit is 2000 chars - split into multiple messages if needed
	const maxLength = 1950; // Leave some buffer
	if (content.length > maxLength) {
		// Try to split at sentence boundaries
		const firstPart = content.slice(0, maxLength);
		const lastPeriod = firstPart.lastIndexOf(".");
		const lastNewline = firstPart.lastIndexOf("\n");
		const splitPoint = Math.max(lastPeriod, lastNewline);

		if (splitPoint > maxLength * 0.7) {
			// Good split point found
			return {
				parts: [
					content.slice(0, splitPoint + 1),
					content.slice(splitPoint + 1)
				]
			};
		} else {
			// Force split
			return {
				parts: [
					content.slice(0, maxLength) + "...",
					content.slice(maxLength)
				]
			};
		}
	}

	return { parts: [content] };
}

client.once(Events.ClientReady, (c) => {
	console.log(`🤖 Logged in as ${c.user.tag}`);
	console.log(`🔗 Using direct Cloudflare API calls (same as cli.js)`);
});

client.on(Events.InteractionCreate, async (interaction) => {
	if (!interaction.isChatInputCommand()) return;
	if (interaction.commandName !== "ask") return;

	const question = interaction.options.getString("question", true);
	const ephemeralOption = interaction.options.getBoolean("ephemeral");
	const ephemeral = ephemeralOption !== null ? ephemeralOption : true;
	const flags = ephemeral ? MessageFlags.Ephemeral : undefined;

	// Track if we successfully deferred
	let deferred = false;

	// Try to defer immediately - Discord requires response within 3 seconds
	try {
		if (interaction.isRepliable() && !interaction.replied && !interaction.deferred) {
			await interaction.deferReply({ flags });
			deferred = true;
			console.log(`[Bot] Deferred reply for question: "${question}"`);
		} else {
			console.warn("[Bot] Interaction already handled or not repliable, skipping defer");
			return;
		}
	} catch (deferErr) {
		// If defer fails, log and return - can't recover from this
		console.error("[Bot] Failed to defer reply:", deferErr.message || deferErr);
		if (deferErr.code === 10062 || deferErr.message?.includes("Unknown interaction")) {
			console.error("[Bot] Interaction expired or unknown - cannot respond. This usually means:");
			console.error("  1. The bot took longer than 3 seconds to acknowledge");
			console.error("  2. Multiple bot instances are running");
			console.error("  3. The bot was restarted while a command was pending");
			return;
		}
		// For other errors, try to reply directly (but this is unlikely to work)
		console.error("[Bot] Trying direct reply as fallback...");
		try {
			await interaction.reply({ content: "⏳ Processing your question...", flags: MessageFlags.Ephemeral });
			deferred = true;
		} catch (replyErr) {
			console.error("[Bot] Failed to reply directly:", replyErr.message || replyErr);
			return;
		}
	}

	try {

		const data = await queryWorker(question);
		console.log(`[Bot] Query complete. Matches: ${data.matches?.length || 0}`);
		const { answer, references } = data || {};
		const formatted = await formatAnswer(answer, references);

		// Check if interaction is still valid before replying
		if (!interaction.isRepliable()) {
			console.error("[Bot] Interaction is no longer valid (expired or already replied)");
			return;
		}

		// Send first part (or only part if single message)
		if (interaction.deferred) {
			await interaction.editReply({ content: formatted.parts[0] });
		} else if (interaction.replied) {
			await interaction.followUp({ content: formatted.parts[0], flags: MessageFlags.Ephemeral });
		} else {
			console.error("[Bot] Interaction not deferred or replied - cannot send answer");
			return;
		}

		// Send additional parts if message was split
		if (formatted.parts.length > 1) {
			for (let i = 1; i < formatted.parts.length; i++) {
				await interaction.followUp({ content: formatted.parts[i], flags: MessageFlags.Ephemeral });
			}
		}
	} catch (err) {
		console.error("[Bot] Error processing query:", err);

		// Handle Discord API errors (like unknown interaction)
		if (err.code === 10062 || err.message?.includes("Unknown interaction")) {
			console.error("[Bot] Interaction expired or unknown - this usually means the bot took too long to respond or the interaction was already handled");
			return; // Can't reply to expired interactions
		}

		// Provide more specific error messages
		let reason = "Unknown error";
		if (err.code === "ECONNREFUSED" || err.code === "ENOTFOUND") {
			reason = `Cannot connect to Cloudflare API. Check your network connection.`;
		} else if (err.code === "ETIMEDOUT") {
			reason = "Request timed out (took longer than 30 seconds)";
		} else if (err.response?.data) {
			reason = typeof err.response.data === "object"
				? JSON.stringify(err.response.data)
				: err.response.data;
		} else {
			reason = err.message || String(err);
		}

		const msg = `❌ Error processing query: ${reason}`;

		try {
			// Check if interaction is still valid
			if (!interaction.isRepliable()) {
				console.error("[Bot] Cannot reply - interaction expired or already acknowledged");
				return;
			}

			// Only try to reply if we successfully deferred earlier
			if (deferred && (interaction.deferred || interaction.replied)) {
				await interaction.editReply({ content: msg });
			} else if (!deferred && !interaction.replied) {
				// Try to reply directly if we never deferred
				await interaction.reply({ content: msg, flags: MessageFlags.Ephemeral });
			}
		} catch (replyErr) {
			console.error("[Bot] Failed to send error reply:", replyErr.message || replyErr);
		}
	}
});

client.login(DISCORD_TOKEN);

