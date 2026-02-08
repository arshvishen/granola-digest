#!/usr/bin/env node

/**
 * Meeting Digest — Daily summary of yesterday's Granola meetings
 *
 * Uses the official Granola MCP server to fetch meetings,
 * Cloudflare Workers AI for summarization, and Brevo for email.
 *
 * Usage:
 *   node digest.mjs --auth    # First run: authenticate with Granola
 *   node digest.mjs           # Normal run: fetch + summarize + email
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createServer } from 'http';
import { readFile, writeFile, mkdir } from 'fs/promises';
import { existsSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

// Load .env file if present
const envPath = join(new URL('.', import.meta.url).pathname, '.env');
if (existsSync(envPath)) {
  const envContent = await readFile(envPath, 'utf-8');
  for (const line of envContent.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
    if (!process.env[key]) process.env[key] = val;
  }
}

// ======================
// CONFIGURATION
// ======================

const GRANOLA_MCP_URL = 'https://mcp.granola.ai/mcp';
const RECIPIENT_EMAIL = process.env.RECIPIENT_EMAIL || 'arsh.vishen@gmail.com';
const SENDER_EMAIL = process.env.SENDER_EMAIL || 'arsh.vishen@gmail.com';

// Brevo API key
const BREVO_API_KEY = process.env.BREVO_API_KEY;

// Cloudflare Workers AI REST API
const CF_ACCOUNT_ID = process.env.CF_ACCOUNT_ID;
const CF_API_TOKEN = process.env.CF_API_TOKEN;
const CF_AI_MODEL = '@cf/meta/llama-3.1-8b-instruct';

// Validate required env vars (skip for --auth mode which only needs Granola)
const isAuthOnly = process.argv.includes('--auth');
if (!isAuthOnly) {
  const missing = [];
  if (!BREVO_API_KEY) missing.push('BREVO_API_KEY');
  if (!CF_ACCOUNT_ID) missing.push('CF_ACCOUNT_ID');
  if (!CF_API_TOKEN) missing.push('CF_API_TOKEN');
  if (missing.length > 0) {
    console.error(`Missing required environment variables: ${missing.join(', ')}`);
    console.error('Create a .env file or export them. See .env.example for reference.');
    process.exit(1);
  }
}

// Token storage
const DATA_DIR = join(homedir(), '.meeting-digest');
const TOKEN_FILE = join(DATA_DIR, 'tokens.json');
const LOG_FILE = join(DATA_DIR, 'digest.log');

// ======================
// LOGGING
// ======================

async function log(msg) {
  const timestamp = new Date().toISOString();
  const line = `[${timestamp}] ${msg}`;
  console.log(line);
  try {
    await mkdir(DATA_DIR, { recursive: true });
    const existing = existsSync(LOG_FILE) ? await readFile(LOG_FILE, 'utf-8') : '';
    // Keep last 500 lines
    const lines = existing.split('\n').slice(-500);
    lines.push(line);
    await writeFile(LOG_FILE, lines.join('\n'));
  } catch {}
}

// ======================
// OAUTH TOKEN MANAGEMENT
// ======================

async function loadTokens() {
  try {
    if (existsSync(TOKEN_FILE)) {
      const data = await readFile(TOKEN_FILE, 'utf-8');
      return JSON.parse(data);
    }
  } catch {}
  return null;
}

async function saveTokens(tokens) {
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(TOKEN_FILE, JSON.stringify(tokens, null, 2));
}

/**
 * Creates an OAuthClientProvider that works for the Granola MCP server.
 * On first run (--auth), it opens the browser for OAuth.
 * On subsequent runs, it uses the saved tokens.
 */
function createOAuthProvider(isAuthMode) {
  let tokens = null;
  let clientInfo = null;
  let codeVerifier = null;

  return {
    get redirectUrl() {
      return 'http://localhost:19283/callback';
    },

    get clientMetadata() {
      return {
        redirect_uris: ['http://localhost:19283/callback'],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        client_name: 'Meeting Digest',
        client_uri: 'https://localhost',
      };
    },

    async clientInformation() {
      if (clientInfo) return clientInfo;
      try {
        const saved = await loadTokens();
        if (saved?.clientInfo) {
          clientInfo = saved.clientInfo;
          return clientInfo;
        }
      } catch {}
      return undefined;
    },

    async saveClientInformation(info) {
      clientInfo = info;
      const saved = (await loadTokens()) || {};
      saved.clientInfo = info;
      await saveTokens(saved);
    },

    async tokens() {
      if (tokens) return tokens;
      try {
        const saved = await loadTokens();
        if (saved?.tokens) {
          tokens = saved.tokens;
          return tokens;
        }
      } catch {}
      return undefined;
    },

    async saveTokens(newTokens) {
      tokens = newTokens;
      const saved = (await loadTokens()) || {};
      saved.tokens = newTokens;
      await saveTokens(saved);
    },

    async redirectToAuthorization(authUrl) {
      if (!isAuthMode) {
        throw new Error(
          'OAuth tokens expired or missing. Run with --auth to re-authenticate:\n  node digest.mjs --auth'
        );
      }
      console.log('\n🔐 Opening browser for Granola authentication...\n');
      const open = (await import('open')).default;
      await open(authUrl.toString());
    },

    async saveCodeVerifier(verifier) {
      codeVerifier = verifier;
      const saved = (await loadTokens()) || {};
      saved.codeVerifier = verifier;
      await saveTokens(saved);
    },

    async codeVerifier() {
      if (codeVerifier) return codeVerifier;
      try {
        const saved = await loadTokens();
        if (saved?.codeVerifier) {
          codeVerifier = saved.codeVerifier;
          return codeVerifier;
        }
      } catch {}
      return '';
    },
  };
}

/**
 * Waits for the OAuth callback on a local HTTP server.
 * Returns the authorization code from the redirect.
 */
function waitForOAuthCallback() {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      server.close();
      reject(new Error('OAuth callback timed out after 120 seconds'));
    }, 120000);

    const server = createServer((req, res) => {
      const url = new URL(req.url, 'http://localhost:19283');
      if (url.pathname === '/callback') {
        const code = url.searchParams.get('code');
        const error = url.searchParams.get('error');

        res.writeHead(200, { 'Content-Type': 'text/html' });
        if (code) {
          res.end(`
            <html><body style="font-family: Georgia, serif; text-align: center; padding: 60px; background: #f5ebe0; color: #3c2415;">
              <h1>✅ Authenticated!</h1>
              <p>You can close this tab and return to the terminal.</p>
            </body></html>
          `);
          clearTimeout(timeout);
          server.close();
          resolve(code);
        } else {
          res.end(`
            <html><body style="font-family: Georgia, serif; text-align: center; padding: 60px; background: #f5ebe0; color: #3c2415;">
              <h1>❌ Authentication failed</h1>
              <p>${error || 'Unknown error'}</p>
            </body></html>
          `);
          clearTimeout(timeout);
          server.close();
          reject(new Error(`OAuth error: ${error}`));
        }
      }
    });

    server.listen(19283, () => {
      console.log('Waiting for OAuth callback on http://localhost:19283/callback ...');
    });
  });
}

// ======================
// MCP CLIENT
// ======================

async function connectToGranola(isAuthMode) {
  const authProvider = createOAuthProvider(isAuthMode);

  // First attempt — may trigger OAuth redirect via the authProvider
  let callbackPromise = null;
  if (isAuthMode) {
    // Start listening for OAuth callback BEFORE connecting,
    // because connect() may trigger redirectToAuthorization synchronously
    callbackPromise = waitForOAuthCallback();
  }

  const transport1 = new StreamableHTTPClientTransport(
    new URL(GRANOLA_MCP_URL),
    { authProvider }
  );

  const client1 = new Client(
    { name: 'meeting-digest', version: '1.0.0' },
    { capabilities: {} }
  );

  try {
    await client1.connect(transport1);
    // If we get here, tokens were already valid
    if (callbackPromise) {
      // Kill the callback server since we didn't need it
      // (it will timeout harmlessly)
    }
    await log('Connected to Granola MCP');
    return client1;
  } catch (err) {
    if (!isAuthMode) {
      // In non-auth mode, if connection fails, tell user to re-auth
      throw new Error(
        `Could not connect to Granola MCP: ${err.message}\nRun: node digest.mjs --auth`
      );
    }

    // In auth mode, the OAuth redirect should have fired.
    // Wait for the user to complete auth in the browser.
    await log(`First connect triggered OAuth flow. Waiting for browser callback...`);

    try {
      const code = await callbackPromise;
      await log('Received OAuth callback code, finishing auth...');

      // Complete the auth exchange using the first transport
      await transport1.finishAuth(code);

      // Now create a fresh transport + client with the saved tokens
      const transport2 = new StreamableHTTPClientTransport(
        new URL(GRANOLA_MCP_URL),
        { authProvider }
      );

      const client2 = new Client(
        { name: 'meeting-digest', version: '1.0.0' },
        { capabilities: {} }
      );

      await client2.connect(transport2);
      await log('Connected to Granola MCP after OAuth');
      return client2;
    } catch (authErr) {
      throw new Error(`OAuth authentication failed: ${authErr.message}`);
    }
  }
}

// ======================
// FETCH MEETINGS
// ======================

function getYesterdayRange() {
  const now = new Date();
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  yesterday.setHours(0, 0, 0, 0);

  const endOfYesterday = new Date(yesterday);
  endOfYesterday.setHours(23, 59, 59, 999);

  return {
    start: yesterday.toISOString(),
    end: endOfYesterday.toISOString(),
    label: yesterday.toLocaleDateString('en-US', {
      weekday: 'long',
      year: 'numeric',
      month: 'long',
      day: 'numeric',
    }),
  };
}

async function fetchYesterdaysMeetings(client) {
  const { start, end, label } = getYesterdayRange();
  await log(`Fetching meetings for: ${label}`);

  // List available tools to understand what Granola MCP offers
  const toolsResult = await client.listTools();
  const toolNames = toolsResult.tools.map(t => t.name);
  await log(`Available Granola tools: ${toolNames.join(', ')}`);

  // Fetch meetings using the actual Granola MCP tools:
  //   query_granola_meetings, list_meetings, get_meetings, get_meeting_transcript
  let meetings = [];

  // Strategy 1: Try query_granola_meetings with a date-based query
  if (toolNames.includes('query_granola_meetings')) {
    try {
      const result = await client.callTool({
        name: 'query_granola_meetings',
        arguments: { query: `meetings from ${label}` },
      });
      if (result.content) {
        meetings = parseMCPContent(result.content);
        await log(`Found ${meetings.length} meetings via query_granola_meetings`);
      }
    } catch (e) {
      await log(`query_granola_meetings failed: ${e.message}`);
    }
  }

  // Strategy 2: Try list_meetings and filter by date
  if (meetings.length === 0 && toolNames.includes('list_meetings')) {
    try {
      const result = await client.callTool({
        name: 'list_meetings',
        arguments: {},
      });
      if (result.content) {
        const allMeetings = parseMCPContent(result.content);
        meetings = allMeetings.filter(m => {
          const meetDate = m.created_at || m.date || m.timestamp || m.start_time || m.startTime;
          if (!meetDate) return false;
          const d = new Date(meetDate);
          return d >= new Date(start) && d <= new Date(end);
        });
        await log(`Found ${meetings.length} meetings via list_meetings (filtered from ${allMeetings.length} total)`);
      }
    } catch (e) {
      await log(`list_meetings failed: ${e.message}`);
    }
  }

  // Strategy 3: Try get_meetings (may accept date params)
  if (meetings.length === 0 && toolNames.includes('get_meetings')) {
    try {
      const result = await client.callTool({
        name: 'get_meetings',
        arguments: { start_date: start, end_date: end },
      });
      if (result.content) {
        meetings = parseMCPContent(result.content);
        await log(`Found ${meetings.length} meetings via get_meetings`);
      }
    } catch (e) {
      await log(`get_meetings with date args failed: ${e.message}`);
      // Retry without date args
      try {
        const result = await client.callTool({
          name: 'get_meetings',
          arguments: {},
        });
        if (result.content) {
          const allMeetings = parseMCPContent(result.content);
          meetings = allMeetings.filter(m => {
            const meetDate = m.created_at || m.date || m.timestamp || m.start_time || m.startTime;
            if (!meetDate) return false;
            const d = new Date(meetDate);
            return d >= new Date(start) && d <= new Date(end);
          });
          await log(`Found ${meetings.length} meetings via get_meetings (filtered)`);
        }
      } catch (e2) {
        await log(`get_meetings without args also failed: ${e2.message}`);
      }
    }
  }

  // For each meeting, try to get the full transcript
  for (let i = 0; i < meetings.length; i++) {
    const meeting = meetings[i];
    const meetingId = meeting.id || meeting.meeting_id || meeting.document_id;

    if (meetingId && toolNames.includes('get_meeting_transcript')) {
      try {
        const transcriptResult = await client.callTool({
          name: 'get_meeting_transcript',
          arguments: { id: meetingId },
        });
        if (transcriptResult.content) {
          meetings[i].transcript = extractText(transcriptResult.content);
        }
      } catch (e) {
        await log(`get_meeting_transcript failed for ${meetingId}: ${e.message}`);
      }
    }
  }

  return { meetings, dateLabel: label };
}

function parseMCPContent(content) {
  if (!Array.isArray(content)) return [content];
  const results = [];
  for (const item of content) {
    if (item.type === 'text' && item.text) {
      try {
        const parsed = JSON.parse(item.text);
        if (Array.isArray(parsed)) results.push(...parsed);
        else results.push(parsed);
      } catch {
        results.push({ text: item.text });
      }
    }
  }
  return results;
}

function extractText(content) {
  if (!Array.isArray(content)) return String(content);
  return content
    .filter(c => c.type === 'text')
    .map(c => c.text)
    .join('\n');
}

// ======================
// AI SUMMARIZATION
// ======================

async function summarizeMeetings(meetings, dateLabel) {
  if (meetings.length === 0) {
    return { summary: 'No meetings found for yesterday.', decisions: [], actionItems: [] };
  }

  const meetingTexts = meetings.map((m, i) => {
    const title = m.title || m.name || `Meeting ${i + 1}`;
    const attendees = m.attendees || m.participants || [];
    const notes = m.notes || m.text || m.content || '';
    const transcript = m.transcript || '';

    return `## ${title}
Attendees: ${Array.isArray(attendees) ? attendees.join(', ') : attendees || 'Unknown'}
Notes: ${notes}
${transcript ? `Transcript excerpt: ${transcript.slice(0, 2000)}` : ''}`;
  }).join('\n\n---\n\n');

  const prompt = `You are an executive assistant creating a daily meeting digest for ${dateLabel}.

Here are the meetings from yesterday:

${meetingTexts}

Create a structured digest with these sections:

1. SUMMARY: A 2-3 sentence overview of the day's meetings.

2. MEETING RECAPS: For each meeting, write a concise 2-4 sentence recap highlighting what was discussed and any outcomes.

3. DECISIONS: List all decisions that were made across all meetings. If none, say "No explicit decisions recorded."

4. ACTION ITEMS: List all action items, tasks, or follow-ups mentioned, with the responsible person if known. Format as "- [ ] Action item (Owner)". If none, say "No action items identified."

Be concise, specific, and professional. Use the actual content from the meetings — do not invent details.

Output your response in this exact JSON format:
{
  "summary": "Overall summary text",
  "recaps": [{"title": "Meeting title", "recap": "Recap text", "attendees": "list"}],
  "decisions": ["Decision 1", "Decision 2"],
  "actionItems": ["- [ ] Action item 1 (Owner)", "- [ ] Action item 2 (Owner)"]
}`;

  try {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/ai/run/${CF_AI_MODEL}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${CF_API_TOKEN}`,
        },
        body: JSON.stringify({
          messages: [
            {
              role: 'system',
              content: 'You are a precise executive assistant. Output only valid JSON, no other text.',
            },
            { role: 'user', content: prompt },
          ],
          max_tokens: 2048,
          temperature: 0.3,
        }),
      }
    );

    const data = await response.json();
    const text = data.result?.response || '';

    // Try to parse JSON from the response
    try {
      // Extract JSON from potential markdown code blocks
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        return JSON.parse(jsonMatch[0]);
      }
    } catch {}

    // Fallback: return raw text as summary
    return { summary: text, recaps: [], decisions: [], actionItems: [] };
  } catch (e) {
    await log(`AI summarization failed: ${e.message}`);
    return {
      summary: `Found ${meetings.length} meeting(s) but summarization failed.`,
      recaps: meetings.map(m => ({
        title: m.title || 'Meeting',
        recap: m.notes || m.text || 'No notes available',
        attendees: '',
      })),
      decisions: [],
      actionItems: [],
    };
  }
}

// ======================
// EMAIL
// ======================

function buildDigestHtml(digest, dateLabel) {
  const recapsHtml = (digest.recaps || [])
    .map(
      r => `
      <div style="margin-bottom: 24px; padding: 20px; background: #f5ebe0; border-radius: 4px; border-left: 3px solid #c9a84c;">
        <div style="font-family: 'Georgia', serif; font-size: 16px; font-weight: bold; color: #3c2415; margin-bottom: 4px;">
          ${escapeHtml(r.title)}
        </div>
        ${r.attendees ? `<div style="font-size: 12px; color: #6b4c3b; margin-bottom: 10px; letter-spacing: 0.05em;">${escapeHtml(String(r.attendees))}</div>` : ''}
        <div style="font-family: 'Georgia', serif; font-size: 14px; line-height: 1.7; color: #3c2415;">
          ${escapeHtml(r.recap)}
        </div>
      </div>`
    )
    .join('');

  const decisionsHtml =
    digest.decisions && digest.decisions.length > 0
      ? `
      <div style="margin: 28px 0; padding: 20px; background: #fef3e2; border-radius: 4px; border-left: 3px solid #c45b5b;">
        <div style="font-size: 11px; font-weight: bold; text-transform: uppercase; letter-spacing: 0.15em; color: #c45b5b; margin-bottom: 12px;">
          Decisions Made
        </div>
        ${digest.decisions.map(d => `<div style="font-family: 'Georgia', serif; font-size: 14px; line-height: 1.8; color: #3c2415; padding-left: 16px; border-left: 2px solid #e8a0a0; margin-bottom: 8px;">${escapeHtml(d)}</div>`).join('')}
      </div>`
      : '';

  const actionsHtml =
    digest.actionItems && digest.actionItems.length > 0
      ? `
      <div style="margin: 28px 0; padding: 20px; background: #f0f5ed; border-radius: 4px; border-left: 3px solid #5b8a5a;">
        <div style="font-size: 11px; font-weight: bold; text-transform: uppercase; letter-spacing: 0.15em; color: #5b8a5a; margin-bottom: 12px;">
          Action Items
        </div>
        ${digest.actionItems.map(a => `<div style="font-family: 'Georgia', serif; font-size: 14px; line-height: 1.8; color: #3c2415; padding: 4px 0;">${escapeHtml(a)}</div>`).join('')}
      </div>`
      : '';

  return `
    <div style="font-family: 'Georgia', 'Times New Roman', serif; max-width: 600px; margin: 0 auto; padding: 40px 24px; background: #fdf8f0; color: #3c2415;">
      <div style="text-align: center; margin-bottom: 8px;">
        <span style="font-size: 11px; font-weight: bold; text-transform: uppercase; letter-spacing: 0.2em; color: #a08535;">Meeting Digest</span>
      </div>
      <div style="text-align: center; margin-bottom: 32px;">
        <span style="font-size: 22px; color: #3c2415; font-weight: normal;">${escapeHtml(dateLabel)}</span>
      </div>

      <div style="font-family: 'Georgia', serif; font-size: 15px; line-height: 1.8; color: #3c2415; margin-bottom: 28px; padding: 16px; background: #fff; border-radius: 4px; border: 1px solid #e8d5c4;">
        ${escapeHtml(digest.summary || 'No summary available.')}
      </div>

      ${recapsHtml}
      ${decisionsHtml}
      ${actionsHtml}

      <div style="text-align: center; margin-top: 36px; padding-top: 24px; border-top: 1px solid #e8d5c4;">
        <span style="font-size: 11px; color: #a08535; letter-spacing: 0.1em; font-style: italic;">
          Generated by Meeting Digest &middot; Powered by Granola MCP
        </span>
      </div>
    </div>
  `;
}

async function sendDigestEmail(htmlBody, dateLabel) {
  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'api-key': BREVO_API_KEY,
    },
    body: JSON.stringify({
      sender: { name: 'Meeting Digest', email: SENDER_EMAIL },
      to: [{ email: RECIPIENT_EMAIL }],
      subject: `Your meetings — ${dateLabel}`,
      htmlContent: htmlBody,
    }),
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`Email send failed: ${err}`);
  }

  await log('Digest email sent successfully');
  return response.json();
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ======================
// MAIN
// ======================

async function main() {
  const isAuthMode = process.argv.includes('--auth');

  if (isAuthMode) {
    console.log('🔐 Meeting Digest — Authentication Mode');
    console.log('========================================\n');
  } else {
    await log('Meeting Digest — Starting daily digest run');
  }

  // Connect to Granola MCP
  let client;
  try {
    client = await connectToGranola(isAuthMode);
  } catch (e) {
    await log(`Failed to connect to Granola MCP: ${e.message}`);
    if (!isAuthMode) {
      await log('Try running: node digest.mjs --auth');
    }
    process.exit(1);
  }

  if (isAuthMode) {
    console.log('\n✅ Successfully authenticated with Granola MCP!');
    console.log('Tokens saved. The daily digest will now work automatically.\n');

    // Do a test fetch to verify
    try {
      const toolsResult = await client.listTools();
      console.log(`Available tools: ${toolsResult.tools.map(t => t.name).join(', ')}`);
    } catch (e) {
      console.log(`Warning: Could not list tools: ${e.message}`);
    }

    await client.close();
    process.exit(0);
  }

  // Normal digest mode
  try {
    // Fetch yesterday's meetings
    const { meetings, dateLabel } = await fetchYesterdaysMeetings(client);
    await log(`Found ${meetings.length} meeting(s) for ${dateLabel}`);

    if (meetings.length === 0) {
      await log('No meetings yesterday — skipping email');
      await client.close();
      process.exit(0);
    }

    // Summarize with AI
    const digest = await summarizeMeetings(meetings, dateLabel);
    await log('AI summarization complete');

    // Build and send email
    const html = buildDigestHtml(digest, dateLabel);
    await sendDigestEmail(html, dateLabel);

    await log('Daily digest complete ✓');
  } catch (e) {
    await log(`ERROR: ${e.message}`);
    console.error(e);
  } finally {
    try { await client.close(); } catch {}
  }
}

main();
