export default {
	async fetch(request, env) {
		try {
			const { query } = await request.json();
			if (!query) {
				return new Response(JSON.stringify({ error: "Missing query" }), {
					status: 400,
				});
			}

			// 1️⃣ Embed the query
			const embedRes = await fetch(
				`https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/ai/run/@cf/baai/bge-base-en-v1.5`,
				{
					method: "POST",
					headers: {
						"Authorization": `Bearer ${env.CLOUDFLARE_API_TOKEN}`,
						"Content-Type": "application/json",
					},
					body: JSON.stringify({ text: [query] }),
				}
			);

			const embedData = await embedRes.json();

			// 2️⃣ Extract vector in a robust way
			const vector =
				embedData?.result?.data?.[0] ||
				embedData?.data?.[0]?.embedding ||
				embedData?.data?.[0] ||
				[];

			if (!Array.isArray(vector) || vector.length !== 768) {
				return new Response(
					JSON.stringify({
						error: `Invalid embedding vector (${vector.length || 0} dimensions)`,
						debug: embedData,
					}),
					{ status: 400 }
				);
			}

			// 3️⃣ Query Vectorize using REST API (more reliable for metadata)
			const vectorizeUrl = `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/vectorize/v2/indexes/${env.VECTORIZE_INDEX}/query`;
			const vectorizeRes = await fetch(vectorizeUrl, {
				method: "POST",
				headers: {
					"Authorization": `Bearer ${env.CLOUDFLARE_API_TOKEN}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					vector: vector,
					topK: 10,  // ✅ More focused
					returnMetadata: "all",
				}),
			});

			const vectorizeData = await vectorizeRes.json();

			if (!vectorizeData.success) {
				console.error("Vectorize query error:", vectorizeData);
				return new Response(JSON.stringify({
					error: "Vectorize query failed",
					details: vectorizeData
				}), { status: 500 });
			}

			const matches = vectorizeData.result?.matches || [];
			const lowerQuery = query.toLowerCase();
			const queryWords = lowerQuery.split(/\s+/).filter(w => w.length > 2); // Filter out short words

			// 1️⃣ FIRST: Check if query matches any filename
			let matchedFile = null;
			let matchedFileScore = -1;
			const filesInMatches = new Map(); // filename -> {matches, maxScore}

			// Group matches by filename and find best matching file
			for (const m of matches) {
				const meta = m.metadata || m.metadata_json || {};
				const filename = meta.filename || "";
				const lowerFilename = filename.toLowerCase();

				// Check if any query word matches the filename
				const filenameMatches = queryWords.some(word =>
					lowerFilename.includes(word) || word.includes(lowerFilename.split('.')[0])
				);

				if (filenameMatches) {
					if (!filesInMatches.has(filename)) {
						filesInMatches.set(filename, { matches: [], maxScore: -1 });
					}
					const fileData = filesInMatches.get(filename);
					fileData.matches.push(m);
					if (m.score > fileData.maxScore) {
						fileData.maxScore = m.score;
					}
				}
			}

			// Get the top-scoring matching file
			if (filesInMatches.size > 0) {
				for (const [filename, fileData] of filesInMatches.entries()) {
					if (fileData.maxScore > matchedFileScore) {
						matchedFileScore = fileData.maxScore;
						matchedFile = filename;
					}
				}
			}

			let finalMatches;
			let context;

			// 2️⃣ If filename matched, get ALL chunks from that file
			if (matchedFile) {
				console.log(`✅ Filename matched: ${matchedFile} - getting ALL chunks from this file`);

				// Get ALL chunks from this file using a dummy vector query
				const allChunksRes = await fetch(vectorizeUrl, {
					method: "POST",
					headers: {
						"Authorization": `Bearer ${env.CLOUDFLARE_API_TOKEN}`,
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						vector: new Array(768).fill(0), // Dummy vector to get all chunks
						topK: 1000, // Get as many as possible
						returnMetadata: "all",
					}),
				});

				const allChunksData = await allChunksRes.json();
				if (allChunksData.success) {
					// Filter to only chunks from the matched file
					const allMatches = allChunksData.result?.matches || [];
					const fileChunks = allMatches.filter(m => {
						const meta = m.metadata || m.metadata_json || {};
						return meta.filename === matchedFile;
					});

					if (fileChunks.length > 0) {
						// Sort by chunk index (extract from ID: fileId-chunkIndex)
						fileChunks.sort((a, b) => {
							const aIdx = parseInt(a.id.split("-").pop() || "0", 10);
							const bIdx = parseInt(b.id.split("-").pop() || "0", 10);
							return aIdx - bIdx; // Sort ascending (first to last)
						});

						finalMatches = fileChunks;
						console.log(`📄 Using ALL ${finalMatches.length} chunks from ${matchedFile} (sorted by position)`);

						// Build context from ALL chunks using previews
						context = finalMatches
							.map((m) => {
								const meta = m.metadata || m.metadata_json || {};
								return meta.preview || meta.content || "";
							})
							.filter(text => text.length > 0)
							.join("\n---\n");
					} else {
						console.warn(`⚠️ No chunks found for file ${matchedFile} in all chunks query`);
						// Fallback to top matches
						finalMatches = matches.slice(0, 10);
						context = finalMatches
							.map((m) => {
								const meta = m.metadata || m.metadata_json || {};
								return meta.preview || meta.content || "";
							})
							.filter(text => text.length > 0)
							.join("\n---\n");
					}
				} else {
					console.warn(`⚠️ Failed to get all chunks:`, allChunksData);
					// Fallback to top matches
					finalMatches = matches.slice(0, 10);
					context = finalMatches
						.map((m) => {
							const meta = m.metadata || m.metadata_json || {};
							return meta.preview || meta.content || "";
						})
						.filter(text => text.length > 0)
						.join("\n---\n");
				}
			} else {
				// 3️⃣ No filename match - use previews from top matches
				console.log(`📋 No filename match - using top ${Math.min(10, matches.length)} matches with previews`);
				finalMatches = matches.slice(0, 10);
				context = finalMatches
					.map((m) => {
						const meta = m.metadata || m.metadata_json || {};
						return meta.preview || meta.content || "";
					})
					.filter(text => text.length > 0)
					.join("\n---\n");
			}

			// 4️⃣ Generate the answer with better prompt
			const systemPrompt = `You are a helpful assistant that answers questions based on meeting notes and documents.

Instructions:
- Answer the question directly and accurately using information from the context
- If the question asks "what is X" or "tell me about X", provide a clear explanation from the context
- If asking about meetings, provide specific details like date, attendees, topics discussed
- If the information is in the context, use it. If not, say so clearly
- Be specific and cite relevant details from the context
- Do not make up information that isn't in the context`;

			const userPrompt = `Context from documents:
${context}

Question: ${query}

Answer the question using the information from the context above. Be specific and accurate.`;

			const llmRes = await env.AI.run("@cf/meta/llama-3-8b-instruct", {
				messages: [
					{ role: "system", content: systemPrompt },
					{ role: "user", content: userPrompt },
				],
			});

			return new Response(
				JSON.stringify({
					answer: llmRes?.response || "(no response)",
					matches: finalMatches.map((m) => {
						const meta = m.metadata || m.metadata_json || {};
						return {
							id: m.id,
							score: m.score,
							preview: meta.preview || meta.content || "(no preview)",
							metadata: meta  // Return full metadata if available
						};
					}),
				}),
				{ headers: { "Content-Type": "application/json" } }
			);
		} catch (err) {
			return new Response(JSON.stringify({ error: err.message }), {
				status: 500,
			});
		}
	},
};
