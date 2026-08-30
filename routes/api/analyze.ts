/// <reference lib="deno.unstable" />
import { Handlers } from "$fresh/server.ts";
import { analysisConfig } from "../../config/analysis.ts";
import { EthosActivity, AnalysisResult, ProfileAnalysis } from "../../types/ethos.ts";

const OPENROUTER_API_KEY = Deno.env.get("OPENROUTER_API_KEY");
const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

// Deno KV cache for analysis results
const kv = await Deno.openKv();
const CACHE_DURATION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

// This endpoint is unauthenticated and `userkey` becomes the KV key of a 7-day
// cache entry, so an unconstrained value lets a caller write arbitrary keys into
// the shared cache. Ethos userkeys are of the form `profileId:1` or
// `service:x.com:123`, so restrict to that character set and length.
const USERKEY_PATTERN = /^[A-Za-z0-9:._-]{1,128}$/;
// Every activity is forwarded to a paid LLM, so the request body must be bounded:
// otherwise one POST can spend an arbitrary amount of the configured API budget.
const MAX_ACTIVITIES = 200;
const MAX_CONTENT_LENGTH = 1_000;
// Without a timeout a hung OpenRouter connection keeps this request alive
// indefinitely. Generation is slow, so the bound is minutes rather than seconds.
const OPENROUTER_TIMEOUT_MS = 120_000;

// The category set is fixed by config/analysis.ts. The model's reply is untrusted
// text, so unknown keys are dropped and every score is coerced to a finite number
// in 0..1 before being cached and rendered - an out-of-range or NaN value would
// otherwise reach chart geometry (islands/ProfileAnalysis.tsx and
// routes/api/og-image.ts) and produce broken or unbounded output.
function sanitizeAnalysisResult(raw: unknown): AnalysisResult {
  const sanitized: Record<string, number> = {};
  if (typeof raw !== "object" || raw === null) return sanitized as AnalysisResult;

  const values = raw as Record<string, unknown>;
  for (const category of analysisConfig.categories) {
    const parsed = Number(values[category.name]);
    sanitized[category.name] = Number.isFinite(parsed)
      ? Math.min(Math.max(parsed, 0), 1)
      : 0;
  }
  return sanitized as AnalysisResult;
}

function truncate(value: unknown, max: number): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

export const handler: Handlers = {
  async POST(req) {
    try {
      const { userkey, activities } = await req.json();

      if (
        typeof userkey !== "string" || !USERKEY_PATTERN.test(userkey) ||
        !activities || !Array.isArray(activities) ||
        activities.length > MAX_ACTIVITIES
      ) {
        return new Response(
          JSON.stringify({ error: "userkey and activities array are required" }),
          {
            status: 400,
            headers: { "Content-Type": "application/json" }
          }
        );
      }

      // Check cache first
      const cacheKey = ["analysis", userkey];
      const cachedResult = await kv.get<ProfileAnalysis>(cacheKey);
      
      if (cachedResult.value) {
        console.log(`Returning cached analysis for userkey: ${userkey}`);
        return new Response(
          JSON.stringify(cachedResult.value),
          {
            headers: { 
              "Content-Type": "application/json",
              "Access-Control-Allow-Origin": "*"
            }
          }
        );
      }

      if (!OPENROUTER_API_KEY) {
        console.error("OpenRouter API key not found in environment variables");
        // Enumerating environment variable names into the log was removed: it
        // discloses deployment configuration for no diagnostic benefit.
        return new Response(
          JSON.stringify({ error: "OpenRouter API key not configured" }),
          { 
            status: 500,
            headers: { "Content-Type": "application/json" }
          }
        );
      }

      console.log(`Analyzing ${activities.length} activities for userkey: ${userkey}`);

      // Process activities for analysis
      const reviews = activities.filter((a: EthosActivity) => a.type === 'review');
      const vouches = activities.filter((a: EthosActivity) => a.type === 'vouch');
      
      console.log(`Found ${reviews.length} reviews and ${vouches.length} vouches`);

      if (activities.length === 0) {
        return new Response(
          JSON.stringify({ error: "No reviews or vouches found for analysis" }),
          { 
            status: 400,
            headers: { "Content-Type": "application/json" }
          }
        );
      }

      // Format activities for LLM analysis
      const formattedActivities = activities.map((activity: EthosActivity) => {
        const type = activity.type;
        const authorScore = activity.author.score;
        // Caller-supplied free text is truncated so a few huge activities cannot
        // inflate the prompt (and the bill) beyond the configured bounds.
        const content = truncate(activity.data.comment, MAX_CONTENT_LENGTH);
        const score = activity.data.score || '';

        // Try to extract description from metadata if available
        let description = '';
        try {
          if (activity.data.metadata) {
            const metadata = JSON.parse(activity.data.metadata);
            description = truncate(metadata?.description, MAX_CONTENT_LENGTH);
          }
        } catch (parseError) {
          // Metadata is third-party text and is often not JSON at all; the field is
          // optional, so log at debug level and continue with an empty description
          // rather than swallowing the error silently.
          console.debug("Skipping unparsable activity metadata:", parseError);
        }

        return {
          type,
          authorScore,
          authorName: truncate(
            activity.author.name || activity.author.username || 'Anonymous',
            MAX_CONTENT_LENGTH,
          ),
          content,
          description,
          score,
          timestamp: activity.timestamp,
          llmQualityScore: activity.llmQualityScore
        };
      });

      // Calculate average author score. Author scores are caller-supplied and may
      // be missing, which previously turned the average into NaN and produced
      // `avgAuthorScore: null` in the cached JSON.
      const authorScores = activities
        .map((activity: EthosActivity) => Number(activity.author?.score))
        .filter((score: number) => Number.isFinite(score));
      const avgAuthorScore = authorScores.length > 0
        ? authorScores.reduce((sum: number, score: number) => sum + score, 0) /
          authorScores.length
        : 0;

      // Prepare categories for prompt
      const categoriesText = analysisConfig.categories
        .map(cat => `- ${cat.name}: ${cat.description}`)
        .join('\n');

      // Prepare user prompt
      const userPrompt = analysisConfig.prompt.user
        .replace('{categories}', categoriesText)
        .replace('{vouchMultiplier}', analysisConfig.multipliers.vouch.toString())
        .replace('{reviewMultiplier}', analysisConfig.multipliers.review.toString())
        .replace('{activities}', JSON.stringify(formattedActivities, null, 2));

      console.log(`Sending request to OpenRouter with model: ${analysisConfig.openRouter.model}`);

      // Call OpenRouter API
      const openRouterResponse = await fetch(`${OPENROUTER_BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${OPENROUTER_API_KEY}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://ethos-spidergraph.deno.dev', // Required by OpenRouter
          'X-Title': 'Ethos Spider Graph' // Optional but recommended
        },
        body: JSON.stringify({
          model: analysisConfig.openRouter.model,
          messages: [
            {
              role: 'system',
              content: analysisConfig.prompt.system
            },
            {
              role: 'user',
              content: userPrompt
            }
          ],
          max_tokens: analysisConfig.openRouter.maxTokens,
          temperature: analysisConfig.openRouter.temperature
        }),
        signal: AbortSignal.timeout(OPENROUTER_TIMEOUT_MS)
      });

      if (!openRouterResponse.ok) {
        const errorText = await openRouterResponse.text();
        console.error(`OpenRouter API error: ${openRouterResponse.status} - ${errorText}`);
        throw new Error(`OpenRouter API responded with status: ${openRouterResponse.status}`);
      }

      const openRouterData = await openRouterResponse.json();
      console.log(`OpenRouter response received`);

      // Extract the analysis result. An error-shaped or empty `choices` array
      // previously threw a TypeError here, which surfaced as an opaque 500.
      const analysisText = openRouterData?.choices?.[0]?.message?.content;
      if (typeof analysisText !== "string" || analysisText.length === 0) {
        throw new Error("OpenRouter response contained no message content");
      }

      let analysisResult: AnalysisResult;
      try {
        // Try to extract JSON from the response (handle cases where LLM adds extra text)
        let jsonString = analysisText.trim();

        // Look for JSON object boundaries
        const jsonStart = jsonString.indexOf('{');
        const jsonEnd = jsonString.lastIndexOf('}') + 1;

        if (jsonStart !== -1 && jsonEnd > jsonStart) {
          jsonString = jsonString.substring(jsonStart, jsonEnd);
        }

        analysisResult = sanitizeAnalysisResult(JSON.parse(jsonString));
        console.log('Successfully parsed analysis result');
      } catch (parseError) {
        console.error('Failed to parse analysis result');
        console.error('Parse error:', parseError);
        throw new Error("Failed to parse LLM analysis result");
      }

      // Create profile analysis response
      const profileAnalysis: ProfileAnalysis = {
        userkey,
        timestamp: new Date().toISOString(),
        totalReviews: reviews.length,
        totalVouches: vouches.length,
        avgAuthorScore: Math.round(avgAuthorScore),
        model: analysisConfig.openRouter.model,
        results: analysisResult
      };

      // Cache the result with TTL
      await kv.set(cacheKey, profileAnalysis, { expireIn: CACHE_DURATION_MS });

      console.log(`Cached analysis result for userkey: ${userkey}`);

      return new Response(
        JSON.stringify(profileAnalysis),
        {
          headers: { 
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "*"
          }
        }
      );

    } catch (error) {
      console.error("Error during profile analysis:", error);
      // Upstream (OpenRouter) status text and internal error messages stay in the
      // server log; returning them let a caller probe the provider integration.
      return new Response(
        JSON.stringify({
          error: "Failed to analyze profile"
        }),
        {
          status: 500,
          headers: { "Content-Type": "application/json" }
        }
      );
    }
  },
}; 