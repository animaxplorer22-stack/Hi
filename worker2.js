/*
============================================================
  MICROCORE REGISTRY – SINGLE FILE DEPLOYMENT
============================================================
  1. Create a new Worker in Cloudflare Dashboard.
  2. Copy and paste this entire code.
  3. Create a KV namespace (name: register_kv) – you already have the ID.
  4. In Worker Settings → Variables → KV Namespace Bindings, add:
       Variable name: KV
       KV namespace: select the one you created.
  5. Click Save and Deploy.
  6. Test: https://your-worker-name.workers.dev/health

  That's it. No other files.
============================================================
*/

import * as secp from 'https://cdn.jsdelivr.net/npm/@noble/secp256k1@1.7.1/index.js';

const MAX_NODES = 1000;
const REGISTRATION_TTL = 3600; // 1 hour
const MIN_TIMESTAMP_AGE = 300; // 5 minutes

function verifySignature(publicKeyHex, message, signatureHex) {
  try {
    const publicKey = secp.Point.fromHex(publicKeyHex);
    const sig = secp.Signature.fromHex(signatureHex);
    const msgHash = secp.utils.sha256(message);
    return secp.verify(sig, msgHash, publicKey);
  } catch (_) {
    return false;
  }
}

function isValidNodeId(id) {
  return /^MCR_[A-F0-9]{32}$/.test(id);
}

function isValidWsUrl(url) {
  try {
    const parsed = new URL(url);
    return (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') &&
           parsed.pathname === '/ws';
  } catch (_) {
    return false;
  }
}

function isExpired(entry, now) {
  return (now - entry.timestamp) > REGISTRATION_TTL;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    // Health check
    if (path === '/health' && request.method === 'GET') {
      return new Response(JSON.stringify({ status: 'ok' }), {
        status: 200,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' }
      });
    }

    // Register endpoint
    if (path === '/register' && request.method === 'POST') {
      try {
        const { node_id, ws_url, public_key, signature, timestamp } = await request.json();

        if (!node_id || !ws_url || !public_key || !signature || !timestamp) {
          return new Response(JSON.stringify({ error: 'Missing fields' }), {
            status: 400,
            headers: { ...corsHeaders, 'Content-Type': 'application/json' }
          });
        }
        if (!isValidNodeId(node_id)) {
          return new Response(JSON.stringify({ error: 'Invalid node_id' }), { status: 400, headers: corsHeaders });
        }
        if (!isValidWsUrl(ws_url)) {
          return new Response(JSON.stringify({ error: 'Invalid ws_url' }), { status: 400, headers: corsHeaders });
        }
        if (typeof timestamp !== 'number' || isNaN(timestamp) || timestamp <= 0) {
          return new Response(JSON.stringify({ error: 'Invalid timestamp' }), { status: 400, headers: corsHeaders });
        }

        const now = Math.floor(Date.now() / 1000);
        if (Math.abs(now - timestamp) > MIN_TIMESTAMP_AGE) {
          return new Response(JSON.stringify({ error: 'Timestamp too old or future' }), { status: 400, headers: corsHeaders });
        }

        const message = node_id + ws_url + String(timestamp);
        const isValid = verifySignature(public_key, message, signature);
        if (!isValid) {
          return new Response(JSON.stringify({ error: 'Invalid signature' }), { status: 401, headers: corsHeaders });
        }

        // Store in KV
        const nodeKey = `node:${node_id}`;
        const entry = {
          node_id,
          ws_url,
          public_key,
          signature,
          timestamp,
          created_at: now
        };
        await env.KV.put(nodeKey, JSON.stringify(entry));

        // Update active list
        let activeList = await env.KV.get('active_nodes', 'json') || [];
        if (!activeList.includes(node_id)) {
          activeList.push(node_id);
          // Prune expired
          const now2 = Math.floor(Date.now() / 1000);
          let validIds = [];
          for (const id of activeList) {
            const raw = await env.KV.get(`node:${id}`);
            if (raw) {
              try {
                const e = JSON.parse(raw);
                if (!isExpired(e, now2)) {
                  validIds.push(id);
                } else {
                  await env.KV.delete(`node:${id}`);
                }
              } catch (_) { }
            }
          }
          if (validIds.length > MAX_NODES) {
            const entries = [];
            for (const id of validIds) {
              const raw = await env.KV.get(`node:${id}`);
              if (raw) {
                try {
                  const e = JSON.parse(raw);
                  entries.push({ id, timestamp: e.timestamp });
                } catch (_) { }
              }
            }
            entries.sort((a, b) => b.timestamp - a.timestamp);
            const keepIds = entries.slice(0, MAX_NODES).map(e => e.id);
            activeList = keepIds;
          } else {
            activeList = validIds;
          }
          await env.KV.put('active_nodes', JSON.stringify(activeList));
        }

        return new Response(JSON.stringify({ status: 'registered' }), {
          status: 200,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Invalid request' }), {
          status: 400,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }
    }

    // Peers endpoint
    if (path === '/peers' && request.method === 'GET') {
      try {
        const now = Math.floor(Date.now() / 1000);
        const activeList = await env.KV.get('active_nodes', 'json') || [];
        const entries = [];
        const toRemove = [];
        for (const nodeId of activeList) {
          const raw = await env.KV.get(`node:${nodeId}`);
          if (raw) {
            try {
              const entry = JSON.parse(raw);
              if (isExpired(entry, now)) {
                toRemove.push(nodeId);
                await env.KV.delete(`node:${nodeId}`);
                continue;
              }
              entries.push(entry);
            } catch (_) { }
          } else {
            toRemove.push(nodeId);
          }
        }
        if (toRemove.length > 0) {
          const newList = activeList.filter(id => !toRemove.includes(id));
          await env.KV.put('active_nodes', JSON.stringify(newList));
        }
        return new Response(JSON.stringify({ peers: entries }), {
          status: 200,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Internal error' }), {
          status: 500,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' }
        });
      }
    }

    return new Response('Not found', { status: 404, headers: corsHeaders });
  },

  // Optional cron trigger for cleanup (set in dashboard or via cron trigger)
  async scheduled(event, env, ctx) {
    const now = Math.floor(Date.now() / 1000);
    const activeList = await env.KV.get('active_nodes', 'json') || [];
    const toRemove = [];
    for (const nodeId of activeList) {
      const raw = await env.KV.get(`node:${nodeId}`);
      if (raw) {
        try {
          const entry = JSON.parse(raw);
          if (isExpired(entry, now)) {
            toRemove.push(nodeId);
            await env.KV.delete(`node:${nodeId}`);
          }
        } catch (_) {
          toRemove.push(nodeId);
          await env.KV.delete(`node:${nodeId}`);
        }
      } else {
        toRemove.push(nodeId);
      }
    }
    if (toRemove.length > 0) {
      const newList = activeList.filter(id => !toRemove.includes(id));
      await env.KV.put('active_nodes', JSON.stringify(newList));
    }
  }
};