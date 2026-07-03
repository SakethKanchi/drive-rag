import dotenv from "dotenv";
import { Routes } from "discord-api-types/v10";
import { REST } from "@discordjs/rest";
// Avoid importing discord.js here to prevent ESM/CJS resolution issues during registration

dotenv.config();

const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
const DISCORD_APP_ID = process.env.DISCORD_APP_ID; // Application (client) ID
const DISCORD_GUILD_ID = process.env.DISCORD_GUILD_ID; // Optional for guild-scoped registration

if (!DISCORD_TOKEN || !DISCORD_APP_ID) {
	console.error("DISCORD_TOKEN and DISCORD_APP_ID are required.");
	process.exit(1);
}

const commands = [
    {
        name: "ask",
        description: "Ask the RAG worker a question",
        type: 1, // CHAT_INPUT
        options: [
            {
                type: 3, // STRING
                name: "question",
                description: "Your question",
                required: true
            },
            {
                type: 5, // BOOLEAN
                name: "ephemeral",
                description: "Show answer only to you (default true)",
                required: false
            }
        ]
    }
];

const rest = new REST({ version: "10" }).setToken(DISCORD_TOKEN);

async function main() {
	try {
		if (DISCORD_GUILD_ID) {
			console.log("Registering guild commands...", DISCORD_GUILD_ID);
			await rest.put(
				Routes.applicationGuildCommands(DISCORD_APP_ID, DISCORD_GUILD_ID),
				{ body: commands }
			);
			console.log("✅ Guild commands registered.");
		} else {
			console.log("Registering global commands (may take up to 1 hour to propagate)...");
			await rest.put(Routes.applicationCommands(DISCORD_APP_ID), { body: commands });
			console.log("✅ Global commands registered.");
		}
	} catch (err) {
		console.error("❌ Failed to register commands:", err);
		process.exit(1);
	}
}

main();

