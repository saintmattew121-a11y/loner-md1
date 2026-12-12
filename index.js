import makeWASocket, {
  useMultiFileAuthState,
  downloadMediaMessage,
  normalizeMessageContent,
  fetchLatestBaileysVersion,
  DisconnectReason,
} from '@whiskeysockets/baileys'
import pino from 'pino'
import http from 'http'
import fs from 'fs'
import yts from 'yt-search'
import ytdl from '@distube/ytdl-core'
import QRCode from 'qrcode'
import { Sticker, StickerTypes } from 'wa-sticker-formatter'

const BOT = 'Loner MD'
const PREFIX = '.'
const OWNER = (process.env.OWNER_NUMBER || '').replace(/\D/g, '') // digits only, with country code
const OWNER_JID = OWNER + '@s.whatsapp.net'
const AI_KEY = process.env.ANTHROPIC_API_KEY
const PAIR_SECRET = process.env.PAIR_SECRET || ''

const settings = { autoViewOnce: true, autoStatus: false, antiDelete: true }
const antilinkGroups = new Set()
const welcomeGroups = new Set()
const log = pino({ level: 'silent' })

// short-lived cache of recent messages, keyed by "remoteJid:id", so a delete can be restored
const recentMessages = new Map()
const MAX_CACHE = 500
function cacheMessage(m) {
  const key = `${m.key.remoteJid}:${m.key.id}`
  recentMessages.set(key, m)
  if (recentMessages.size > MAX_CACHE) recentMessages.delete(recentMessages.keys().next().value)
}

let lastPairingCode = null
let lastQrDataUrl = null

// ---------------------------------------------------------------------------
// tiny web server: health check for Render + a locked pairing page
// ---------------------------------------------------------------------------
http
  .createServer((req, res) => {
    if (req.url.startsWith('/pair')) {
      const given = new URL(req.url, 'http://x').searchParams.get('key')
      if (!PAIR_SECRET || given !== PAIR_SECRET) {
        res.statusCode = 403
        return res.end('forbidden')
      }
      res.setHeader('content-type', 'text/html')
      const codeBlock = lastPairingCode
        ? `<h1 style="color:#0f0;font-family:monospace;letter-spacing:4px">${lastPairingCode}</h1>`
        : `<p style="color:#888">No code yet — refresh shortly.</p>`
      return res.end(`<meta http-equiv="refresh" content="20">
        <body style="display:flex;flex-direction:column;gap:16px;justify-content:center;align-items:center;height:100vh;margin:0;background:#111;color:#fff;font-family:sans-serif">
          <p>WhatsApp &rarr; Linked devices &rarr; Link with phone number:</p>
          ${codeBlock}
        </body>`)
    }
    res.end('ok')
  })
  .listen(process.env.PORT || 3000)

// ---------------------------------------------------------------------------
// media helpers
// ---------------------------------------------------------------------------
const MEDIA_FIELD = { imageMessage: 'image', videoMessage: 'video', audioMessage: 'audio' }

const mediaType = (content) => Object.keys(MEDIA_FIELD).find((k) => content?.[k])

async function grab(msg) {
  return downloadMediaMessage(msg, 'buffer', {}, { logger: log })
}

async function sendMedia(sock, jid, type, buf, caption = '') {
  const field = MEDIA_FIELD[type]
  if (field === 'audio') return sock.sendMessage(jid, { audio: buf, mimetype: 'audio/mpeg' })
  return sock.sendMessage(jid, { [field]: buf, caption })
}

async function toBuffer(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return Buffer.concat(chunks)
}

function quotedAsMessage(m, ctx) {
  return {
    key: { remoteJid: m.key.remoteJid, id: ctx.stanzaId, participant: ctx.participant },
    message: ctx.quotedMessage,
  }
}

// ---------------------------------------------------------------------------
// AI helper
// ---------------------------------------------------------------------------
async function ask(prompt, system = `You are ${BOT}, a concise, witty WhatsApp assistant.`) {
  if (!AI_KEY) return 'AI is not set up. Add ANTHROPIC_API_KEY.'
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': AI_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: 'claude-sonnet-4-6',
      max_tokens: 800,
      system,
      messages: [{ role: 'user', content: prompt }],
    }),
  })
  const data = await r.json()
  return data.content?.map((b) => b.text || '').join('') || 'No response.'
}

// ---------------------------------------------------------------------------
// group helpers
// ---------------------------------------------------------------------------
const num = (jid = '') => jid.split('@')[0].split(':')[0]

const targetsOf = (ctx) => [
  ...(ctx?.mentionedJid || []),
  ...(ctx?.quotedMessage && ctx?.participant ? [ctx.participant] : []),
]

async function adminGate({ sock, jid, m, isOwner }, needBotAdmin = true) {
  if (!jid.endsWith('@g.us')) {
    await sock.sendMessage(jid, { text: 'Groups only.' }, { quoted: m })
    return null
  }
  const meta = await sock.groupMetadata(jid)
  const isAdmin = (n) => meta.participants.some((p) => num(p.id) === n && p.admin)
  if (!isOwner && !isAdmin(num(m.key.participant))) {
    await sock.sendMessage(jid, { text: 'Admins only.' }, { quoted: m })
    return null
  }
  if (needBotAdmin && !isAdmin(num(sock.user.id))) {
    await sock.sendMessage(jid, { text: 'Make me an admin first.' }, { quoted: m })
    return null
  }
  return meta
}

// ---------------------------------------------------------------------------
// Tensura RPG system — canon races only, per-person sheets, branching story
// ---------------------------------------------------------------------------
const DATA_FILE = './players.json'
let players = {}
try {
  players = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))
} catch {
  players = {}
}
function savePlayers() {
  try {
    fs.writeFileSync(DATA_FILE, JSON.stringify(players, null, 2))
  } catch (e) {
    console.error('player save failed:', e.message)
  }
}
function getPlayer(id) {
  if (!players[id]) {
    players[id] = {
      name: null,
      race: null,
      level: 1,
      ep: 100, // Energy Points — canon power stat
      magicCrystals: 50, // canon currency
      skills: { extra: [], unique: [], ultimate: [] },
      mission: null,
      story: { chapter: 0, summary: 'A new arrival stirs in the world of Tensura, yet to make their mark.' },
    }
  }
  return players[id]
}

const RACES = {
  human: { label: 'Human', trait: 'No innate boosts, but unmatched growth ceiling and skill versatility.', epMult: 1.0 },
  goblin: { label: 'Goblin', trait: 'Weak alone, but can evolve to Hobgoblin then Ogre through a strong Naming.', epMult: 0.6 },
  slime: { label: 'Slime', trait: 'Innate Predator and Shapeshift; absorbs and analyzes abilities; hidden ceiling is immense.', epMult: 0.8 },
  orc: { label: 'Orc', trait: 'High physical strength fed by hunger; can spiral into an Orc Disaster under famine.', epMult: 1.3 },
  ogre: { label: 'Ogre', trait: 'Proud warrior race, skilled with blades; evolves into Kijin with a Naming.', epMult: 1.4 },
  lizardman: { label: 'Lizardman', trait: 'Swamp dwellers with natural regeneration and tough scaled hide.', epMult: 1.1 },
  dwarf: { label: 'Dwarf', trait: 'Master smiths and crafters; sturdy, technique over raw power.', epMult: 1.0 },
  dragonewt: { label: 'Dragonewt', trait: 'Rare dragon-blooded race with immense innate EP; very few exist.', epMult: 2.0 },
  beastman: { label: 'Beastman', trait: 'Lycanthrope-type; fast, strong senses, pack-oriented.', epMult: 1.2 },
  spirit: { label: 'Spirit', trait: 'Elemental being, no physical form by default; pure magic, fragile physically.', epMult: 1.3 },
}

const SKILL_POOL = {
  extra: ['Thermal Fluctuation', 'Poison Breath', 'Strength Enhancement', 'Barrier', 'Self-Regeneration', 'Night Vision'],
  unique: ['Predator', 'Great Sage', 'Gluttony', 'Magic Perception', 'Hunter', 'Chef'],
  ultimate: ['Beelzebub, Gluttony King', 'Raphael, Wisdom King', 'Uriel, Purity King', 'Susanoo, Storm King'],
}

const MISSION_TEMPLATES = [
  'A goblin village near Tempest is being raided by monsters',
  'A merchant caravan needs an escort through Great Forest of Jura',
  'Strange magicule readings detected near a labyrinth entrance',
  'A rogue Orc Lord candidate is gathering a horde',
  'A noble in the Kingdom of Falmuth wants a hazardous beast hunted',
  'Something has disturbed the dragon sealed in the mountains',
]

function sheetText(p, id) {
  if (!p.race) return `No character yet. Use ${PREFIX}register <name> to create one — your race is randomized.`
  const r = RACES[p.race]
  return `*${p.name || 'Unnamed'}* — ${r.label}\nLevel ${p.level} | EP ${p.ep}\nMagic Crystals: ${p.magicCrystals}\nTrait: ${r.trait}\nSkills: ${
    [...p.skills.extra, ...p.skills.unique, ...p.skills.ultimate].join(', ') || 'none yet'
  }\nStory progress: Chapter ${p.story.chapter}`
}

// ---------------------------------------------------------------------------
// commands
// ---------------------------------------------------------------------------
const commands = {
  async menu({ sock, jid, m }) {
    const text = `╭─❖ *${BOT}* ❖─╮
*Media*
 ${PREFIX}open — reply to a view-once to reveal it
 ${PREFIX}save — reply to any media/status to save it
 ${PREFIX}status on|off — auto-save contact statuses
 ${PREFIX}vo on|off — auto-save view-once
 ${PREFIX}antidelete on|off — restore deleted messages

*Stickers*
 ${PREFIX}sticker — reply to / send an image or short video
 ${PREFIX}toimg — reply to a sticker

*Music & Video*
 ${PREFIX}play <song>
 ${PREFIX}video <query>
 ${PREFIX}yts <query>

*AI*
 ${PREFIX}ai <question>
 ${PREFIX}tr <lang> <text>
 ${PREFIX}sum — summarise replied text
 ${PREFIX}roast <name>
 ${PREFIX}joke

*Tensura RPG*
 ${PREFIX}register <name> — create your character (race is randomized)
 ${PREFIX}sheet — your character sheet
 ${PREFIX}races — list canon races
 ${PREFIX}race <name> — manually choose your race instead (once)
 ${PREFIX}skills — your learned skills
 ${PREFIX}mission — get a quest
 ${PREFIX}complete — turn in your mission
 ${PREFIX}evolve — attempt a Naming-style evolution
 ${PREFIX}bal — Magic Crystal balance
 ${PREFIX}story <choice> — advance your branching story

*Group (admins)*
 ${PREFIX}tagall  ${PREFIX}hidetag <text>
 ${PREFIX}kick  ${PREFIX}add <number>
 ${PREFIX}promote  ${PREFIX}demote
 ${PREFIX}nuke — remove everyone except the creator
 ${PREFIX}mute  ${PREFIX}unmute
 ${PREFIX}link  ${PREFIX}ginfo
 ${PREFIX}antilink on|off
 ${PREFIX}welcome on|off

*Tools*
 ${PREFIX}ping  ${PREFIX}owner  ${PREFIX}menu
╰───────────╯`
    await sock.sendMessage(jid, { text }, { quoted: m })
  },

  async ping({ sock, jid, m }) {
    await sock.sendMessage(jid, { text: `🏓 ${BOT} is alive.` }, { quoted: m })
  },

  async owner({ sock, jid, m }) {
    await sock.sendMessage(jid, { text: `Owner: wa.me/${OWNER}` }, { quoted: m })
  },

  async open({ sock, m, ctx, isOwner }) {
    if (!isOwner) return
    if (!ctx?.quotedMessage) return sock.sendMessage(OWNER_JID, { text: 'Reply to a view-once with .open' })
    const q = quotedAsMessage(m, ctx)
    const content = normalizeMessageContent(q.message)
    const type = mediaType(content)
    if (!type) return sock.sendMessage(OWNER_JID, { text: 'That is not a media message.' })
    const buf = await grab(q)
    await sendMedia(sock, OWNER_JID, type, buf, content[type].caption || '')
  },

  async save({ sock, m, ctx, isOwner }) {
    if (!isOwner) return
    if (!ctx?.quotedMessage) return sock.sendMessage(OWNER_JID, { text: 'Reply to media or a status with .save' })
    const q = quotedAsMessage(m, ctx)
    const content = normalizeMessageContent(q.message)
    const type = mediaType(content)
    if (!type) {
      const t = content?.conversation || content?.extendedTextMessage?.text
      return sock.sendMessage(OWNER_JID, { text: t ? `Saved text:\n${t}` : 'Nothing to save.' })
    }
    const buf = await grab(q)
    await sendMedia(sock, OWNER_JID, type, buf, content[type].caption || '')
  },

  async status({ sock, jid, m, args, isOwner }) {
    if (!isOwner) return
    settings.autoStatus = args[0] === 'on'
    await sock.sendMessage(jid, { text: `Status saver: ${settings.autoStatus ? 'ON' : 'OFF'}` }, { quoted: m })
  },

  async vo({ sock, jid, m, args, isOwner }) {
    if (!isOwner) return
    settings.autoViewOnce = args[0] !== 'off'
    await sock.sendMessage(jid, { text: `Auto view-once save: ${settings.autoViewOnce ? 'ON' : 'OFF'}` }, { quoted: m })
  },

  async antidelete({ sock, jid, m, args, isOwner }) {
    if (!isOwner) return
    settings.antiDelete = args[0] !== 'off'
    await sock.sendMessage(jid, { text: `Anti-delete: ${settings.antiDelete ? 'ON' : 'OFF'}` }, { quoted: m })
  },

  async sticker({ sock, jid, m, ctx, content }) {
    const src = mediaType(content) ? m : ctx?.quotedMessage ? quotedAsMessage(m, ctx) : null
    const c = src && normalizeMessageContent(src.message)
    const t = c && mediaType(c)
    if (!t || t === 'audioMessage') {
      return sock.sendMessage(jid, { text: 'Send or reply to an image / short video with .sticker' }, { quoted: m })
    }
    const buf = await grab(src)
    const s = new Sticker(buf, { pack: BOT, author: 'bot', type: StickerTypes.FULL, quality: 50 })
    await sock.sendMessage(jid, await s.toMessage(), { quoted: m })
  },

  async toimg({ sock, jid, m, ctx }) {
    if (!ctx?.quotedMessage?.stickerMessage) {
      return sock.sendMessage(jid, { text: 'Reply to a sticker with .toimg' }, { quoted: m })
    }
    const buf = await grab(quotedAsMessage(m, ctx))
    await sock.sendMessage(jid, { image: buf }, { quoted: m })
  },

  async play({ sock, jid, m, text }) {
    if (!text) return sock.sendMessage(jid, { text: 'Usage: .play <song name>' }, { quoted: m })
    const { videos } = await yts(text)
    const v = videos[0]
    if (!v) return sock.sendMessage(jid, { text: 'Nothing found.' }, { quoted: m })
    if (v.seconds > 900) return sock.sendMessage(jid, { text: 'Too long (max 15 min).' }, { quoted: m })
    await sock.sendMessage(jid, { text: `🎵 ${v.title}\n⏱ ${v.timestamp}` }, { quoted: m })
    const buf = await toBuffer(ytdl(v.url, { filter: 'audioonly', quality: 'highestaudio' }))
    await sock.sendMessage(jid, { audio: buf, mimetype: 'audio/mpeg' }, { quoted: m })
  },

  async video({ sock, jid, m, text }) {
    if (!text) return sock.sendMessage(jid, { text: 'Usage: .video <query>' }, { quoted: m })
    const { videos } = await yts(text)
    const v = videos[0]
    if (!v) return sock.sendMessage(jid, { text: 'Nothing found.' }, { quoted: m })
    if (v.seconds > 600) return sock.sendMessage(jid, { text: 'Too long (max 10 min).' }, { quoted: m })
    const buf = await toBuffer(ytdl(v.url, { quality: '18' }))
    await sock.sendMessage(jid, { video: buf, caption: v.title }, { quoted: m })
  },

  async yts({ sock, jid, m, text }) {
    const { videos } = await yts(text || '')
    const out = videos.slice(0, 5).map((v, i) => `${i + 1}. ${v.title} (${v.timestamp})\n${v.url}`).join('\n\n')
    await sock.sendMessage(jid, { text: out || 'Nothing found.' }, { quoted: m })
  },

  async ai({ sock, jid, m, text }) {
    if (!text) return sock.sendMessage(jid, { text: 'Usage: .ai <question>' }, { quoted: m })
    await sock.sendMessage(jid, { text: await ask(text) }, { quoted: m })
  },

  async tr({ sock, jid, m, args }) {
    const [lang, ...rest] = args
    if (!lang || !rest.length) return sock.sendMessage(jid, { text: 'Usage: .tr <language> <text>' }, { quoted: m })
    await sock.sendMessage(
      jid,
      { text: await ask(`Translate to ${lang}. Output only the translation:\n${rest.join(' ')}`) },
      { quoted: m }
    )
  },

  async sum({ sock, jid, m, ctx }) {
    const t = ctx?.quotedMessage?.conversation || ctx?.quotedMessage?.extendedTextMessage?.text
    if (!t) return sock.sendMessage(jid, { text: 'Reply to a text with .sum' }, { quoted: m })
    await sock.sendMessage(jid, { text: await ask(`Summarise in 3 bullets:\n${t}`) }, { quoted: m })
  },

  async roast({ sock, jid, m, text }) {
    await sock.sendMessage(
      jid,
      { text: await ask(`Write a light, friendly one-line roast of ${text || 'me'}. No slurs, nothing cruel.`) },
      { quoted: m }
    )
  },

  async joke({ sock, jid, m }) {
    await sock.sendMessage(jid, { text: await ask('Tell me one short clean joke.') }, { quoted: m })
  },

  async sheet({ sock, jid, m, sender }) {
    const p = getPlayer(sender)
    if (!p.name) p.name = sender
    savePlayers()
    await sock.sendMessage(jid, { text: sheetText(p, sender) }, { quoted: m })
  },

  async register({ sock, jid, m, sender, text }) {
    const p = getPlayer(sender)
    if (p.race) {
      return sock.sendMessage(jid, { text: `Already registered as ${p.name}, the ${RACES[p.race].label}.` }, { quoted: m })
    }
    if (!text) return sock.sendMessage(jid, { text: `Usage: ${PREFIX}register <name>` }, { quoted: m })
    const keys = Object.keys(RACES)
    const key = keys[Math.floor(Math.random() * keys.length)]
    p.name = text
    p.race = key
    p.ep = Math.round(100 * RACES[key].epMult)
    savePlayers()
    const flavor = await ask(
      `In 2 sentences, Tensura canon style, introduce a newly awakened character named ${text} who turns out to be a ${RACES[key].label}. No markdown.`
    )
    await sock.sendMessage(
      jid,
      { text: `🎲 Registration complete!\n${flavor}\n\nRace: ${RACES[key].label}\nTrait: ${RACES[key].trait}\nStarting EP: ${p.ep}` },
      { quoted: m }
    )
  },

  async races({ sock, jid, m }) {
    const list = Object.entries(RACES).map(([k, r]) => `*${r.label}* (${k}) — ${r.trait}`).join('\n\n')
    await sock.sendMessage(jid, { text: `Canon Tensura races:\n\n${list}` }, { quoted: m })
  },

  async race({ sock, jid, m, sender, text }) {
    const key = (text || '').toLowerCase().trim()
    if (!RACES[key]) return sock.sendMessage(jid, { text: `Unknown race. See ${PREFIX}races for the list.` }, { quoted: m })
    const p = getPlayer(sender)
    if (p.race) return sock.sendMessage(jid, { text: `You're already a ${RACES[p.race].label}. Use ${PREFIX}evolve to grow instead.` }, { quoted: m })
    p.race = key
    p.ep = Math.round(100 * RACES[key].epMult)
    savePlayers()
    await sock.sendMessage(jid, { text: `You awaken as a ${RACES[key].label}.\n${RACES[key].trait}` }, { quoted: m })
  },

  async skills({ sock, jid, m, sender }) {
    const p = getPlayer(sender)
    const all = [...p.skills.extra, ...p.skills.unique, ...p.skills.ultimate]
    await sock.sendMessage(jid, { text: all.length ? all.join('\n') : 'No skills yet — try a mission or .evolve.' }, { quoted: m })
  },

  async mission({ sock, jid, m, sender }) {
    const p = getPlayer(sender)
    if (!p.race) return sock.sendMessage(jid, { text: `Pick a race first with ${PREFIX}race.` }, { quoted: m })
    if (p.mission) return sock.sendMessage(jid, { text: `You already have a mission:\n${p.mission}\nUse ${PREFIX}complete when done.` }, { quoted: m })
    const base = MISSION_TEMPLATES[Math.floor(Math.random() * MISSION_TEMPLATES.length)]
    const flavor = await ask(
      `In 2 sentences, in the world of That Time I Got Reincarnated as a Slime, describe this mission for a ${RACES[p.race].label} adventurer: "${base}". No markdown.`
    )
    p.mission = flavor
    savePlayers()
    await sock.sendMessage(jid, { text: `📜 New mission:\n${flavor}` }, { quoted: m })
  },

  async complete({ sock, jid, m, sender }) {
    const p = getPlayer(sender)
    if (!p.mission) return sock.sendMessage(jid, { text: 'No active mission.' }, { quoted: m })
    const epGain = 20 + Math.floor(Math.random() * 30)
    const crystalGain = 10 + Math.floor(Math.random() * 20)
    p.ep += epGain
    p.magicCrystals += crystalGain
    p.mission = null
    if (p.ep > p.level * 150) {
      p.level += 1
      const pool = Object.values(SKILL_POOL).flat()
      const learned = pool[Math.floor(Math.random() * pool.length)]
      const tier = Object.keys(SKILL_POOL).find((t) => SKILL_POOL[t].includes(learned))
      if (!p.skills[tier].includes(learned)) p.skills[tier].push(learned)
      savePlayers()
      return sock.sendMessage(
        jid,
        { text: `Mission complete! +${epGain} EP, +${crystalGain} Magic Crystals.\n🎉 Level up to ${p.level}! Learned: ${learned}` },
        { quoted: m }
      )
    }
    savePlayers()
    await sock.sendMessage(jid, { text: `Mission complete! +${epGain} EP, +${crystalGain} Magic Crystals.` }, { quoted: m })
  },

  async evolve({ sock, jid, m, sender }) {
    const p = getPlayer(sender)
    if (!p.race) return sock.sendMessage(jid, { text: `Pick a race first with ${PREFIX}race.` }, { quoted: m })
    const threshold = p.level * 150
    if (p.ep < threshold) {
      return sock.sendMessage(jid, { text: `Not ready. Need ${threshold} EP (you have ${p.ep}). Run missions to grow.` }, { quoted: m })
    }
    const flavor = await ask(
      `In 2-3 sentences, in Tensura canon style, describe ${p.name || 'the adventurer'} (a ${RACES[p.race].label}) undergoing a Naming-style evolution, gaining power. No markdown.`
    )
    p.ep = Math.round(p.ep * 1.5)
    savePlayers()
    await sock.sendMessage(jid, { text: `✨ Evolution:\n${flavor}\n\nEP is now ${p.ep}.` }, { quoted: m })
  },

  async bal({ sock, jid, m, sender }) {
    const p = getPlayer(sender)
    await sock.sendMessage(jid, { text: `💰 ${p.magicCrystals} Magic Crystals` }, { quoted: m })
  },

  async story({ sock, jid, m, sender, text }) {
    const p = getPlayer(sender)
    if (!p.race) return sock.sendMessage(jid, { text: `Pick a race first with ${PREFIX}race.` }, { quoted: m })
    const choice = text || 'continue'
    const reply = await ask(
      `You are narrating a branching fan-fiction set in That Time I Got Reincarnated as a Slime. The player character is ${
        p.name || 'the adventurer'
      }, a ${RACES[p.race].label}. Story so far: ${p.story.summary}\nPlayer's choice/action: "${choice}"\nWrite the next short scene (4-6 sentences), let the player's choice meaningfully branch the plot away from strict canon where it makes sense, and end with a question prompting their next move. Keep it self-contained.`,
      'You are a Tensura (That Time I Got Reincarnated as a Slime) fan-fiction narrator running an interactive, branching story.'
    )
    p.story.chapter += 1
    p.story.summary = reply.slice(0, 600)
    savePlayers()
    await sock.sendMessage(jid, { text: reply }, { quoted: m })
  },

  async tagall(c) {
    const meta = await adminGate(c, false)
    if (!meta) return
    const ids = meta.participants.map((p) => p.id)
    const text = `📢 ${c.text || 'Attention!'}\n\n` + ids.map((i) => `@${num(i)}`).join(' ')
    await c.sock.sendMessage(c.jid, { text, mentions: ids })
  },

  async hidetag(c) {
    const meta = await adminGate(c, false)
    if (!meta) return
    await c.sock.sendMessage(c.jid, { text: c.text || '👀', mentions: meta.participants.map((p) => p.id) })
  },

  async kick(c) {
    if (!(await adminGate(c))) return
    const t = targetsOf(c.ctx)
    if (!t.length) return c.sock.sendMessage(c.jid, { text: 'Reply to or @mention someone.' }, { quoted: c.m })
    await c.sock.groupParticipantsUpdate(c.jid, t, 'remove')
  },

  async add(c) {
    if (!(await adminGate(c))) return
    const n = (c.args[0] || '').replace(/\D/g, '')
    if (!n) return c.sock.sendMessage(c.jid, { text: 'Usage: .add 15551234567' }, { quoted: c.m })
    await c.sock.groupParticipantsUpdate(c.jid, [n + '@s.whatsapp.net'], 'add')
  },

  async promote(c) {
    if (!(await adminGate(c))) return
    const t = targetsOf(c.ctx)
    if (t.length) await c.sock.groupParticipantsUpdate(c.jid, t, 'promote')
  },

  async demote(c) {
    if (!(await adminGate(c))) return
    const t = targetsOf(c.ctx)
    if (t.length) await c.sock.groupParticipantsUpdate(c.jid, t, 'demote')
  },

  async nuke(c) {
    const meta = await adminGate(c)
    if (!meta) return
    const creator = meta.owner || meta.participants.find((p) => p.admin === 'superadmin')?.id
    if (!creator) {
      return c.sock.sendMessage(c.jid, { text: "Couldn't determine the group creator — aborting." }, { quoted: c.m })
    }
    const botId = c.sock.user.id
    const targets = meta.participants
      .map((p) => p.id)
      .filter((id) => num(id) !== num(creator) && num(id) !== num(botId))
    if (!targets.length) return c.sock.sendMessage(c.jid, { text: 'Nobody to remove.' }, { quoted: c.m })
    await c.sock.sendMessage(
      c.jid,
      { text: `💥 Removing ${targets.length} member(s), keeping only the creator...` },
      { quoted: c.m }
    )
    for (let i = 0; i < targets.length; i += 20) {
      await c.sock.groupParticipantsUpdate(c.jid, targets.slice(i, i + 20), 'remove')
    }
  },

  async mute(c) {
    if (!(await adminGate(c))) return
    await c.sock.groupSettingUpdate(c.jid, 'announcement')
    await c.sock.sendMessage(c.jid, { text: '🔇 Only admins can send messages now.' })
  },

  async unmute(c) {
    if (!(await adminGate(c))) return
    await c.sock.groupSettingUpdate(c.jid, 'not_announcement')
    await c.sock.sendMessage(c.jid, { text: '🔊 Everyone can send messages.' })
  },

  async link(c) {
    if (!(await adminGate(c))) return
    const code = await c.sock.groupInviteCode(c.jid)
    await c.sock.sendMessage(c.jid, { text: `https://chat.whatsapp.com/${code}` }, { quoted: c.m })
  },

  async ginfo(c) {
    const meta = await adminGate(c, false)
    if (!meta) return
    const admins = meta.participants.filter((p) => p.admin).length
    await c.sock.sendMessage(
      c.jid,
      { text: `*${meta.subject}*\nMembers: ${meta.participants.length}\nAdmins: ${admins}\n\n${meta.desc || ''}` },
      { quoted: c.m }
    )
  },

  async antilink(c) {
    if (!(await adminGate(c))) return
    c.args[0] === 'on' ? antilinkGroups.add(c.jid) : antilinkGroups.delete(c.jid)
    await c.sock.sendMessage(c.jid, { text: `Antilink: ${antilinkGroups.has(c.jid) ? 'ON' : 'OFF'}` }, { quoted: c.m })
  },

  async welcome(c) {
    if (!(await adminGate(c, false))) return
    c.args[0] === 'on' ? welcomeGroups.add(c.jid) : welcomeGroups.delete(c.jid)
    await c.sock.sendMessage(
      c.jid,
      { text: `Welcome message: ${welcomeGroups.has(c.jid) ? 'ON' : 'OFF'}` },
      { quoted: c.m }
    )
  },
}

// ---------------------------------------------------------------------------
// socket
// ---------------------------------------------------------------------------
async function start() {
  const { state, saveCreds } = await useMultiFileAuthState('./session')
  const { version } = await fetchLatestBaileysVersion()
  const sock = makeWASocket({
    version,
    auth: state,
    logger: log,
    printQRInTerminal: false,
    browser: [BOT, 'Chrome', '1.0'],
  })

  if (!sock.authState.creds.registered) {
    setTimeout(async () => {
      const code = await sock.requestPairingCode(OWNER)
      lastPairingCode = code
      console.log(`\nPairing code for ${BOT}: ${code}\nWhatsApp > Linked devices > Link with phone number\n`)
    }, 3000)
  }

  sock.ev.on('creds.update', saveCreds)

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr) lastQrDataUrl = await QRCode.toDataURL(qr)
    if (connection === 'open') console.log(`${BOT} online ✅`)
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode
      if (code !== DisconnectReason.loggedOut) start()
      else console.log('Logged out. Delete ./session and re-pair.')
    }
  })

  sock.ev.on('group-participants.update', async ({ id, participants, action }) => {
    if (action !== 'add' || !welcomeGroups.has(id)) return
    const ids = participants.map((p) => (typeof p === 'string' ? p : p.id))
    await sock.sendMessage(id, {
      text: `👋 Welcome ${ids.map((i) => '@' + num(i)).join(' ')}`,
      mentions: ids,
    })
  })

  sock.ev.on('messages.upsert', async ({ messages }) => {
    for (const m of messages) {
      try {
        if (!m.message) continue
        const jid = m.key.remoteJid
        const content = normalizeMessageContent(m.message)
        const sender = num(m.key.participant || jid)
        const isOwner = m.key.fromMe || sender === OWNER

        // a protocolMessage with type REVOKE means someone deleted a message — restore it if we cached it
        if (content?.protocolMessage?.type === 0 || content?.protocolMessage?.type === 'REVOKE') {
          if (settings.antiDelete) {
            const key = content.protocolMessage.key
            const cacheKey = `${key.remoteJid}:${key.id}`
            const original = recentMessages.get(cacheKey)
            if (original) {
              const origContent = normalizeMessageContent(original.message)
              const delType = mediaType(origContent)
              const text = origContent?.conversation || origContent?.extendedTextMessage?.text
              const who = num(original.key.participant || original.key.remoteJid)
              const tag = `🗑️ Deleted message from @${who}`
              if (delType) {
                const buf = await grab(original)
                await sendMedia(sock, OWNER_JID, delType, buf, `${tag}\n${origContent[delType].caption || ''}`)
              } else if (text) {
                await sock.sendMessage(OWNER_JID, { text: `${tag}:\n${text}` })
              }
            }
          }
          continue
        }

        cacheMessage(m)

        // status saver (auto)
        if (jid === 'status@broadcast') {
          const type = mediaType(content)
          if (settings.autoStatus && type && !m.key.fromMe) {
            const buf = await grab(m)
            await sendMedia(sock, OWNER_JID, type, buf, `📥 Status from ${sender}\n${content[type].caption || ''}`)
          }
          continue
        }

        // auto-save view-once to the owner's chat only
        const type = mediaType(content)
        if (settings.autoViewOnce && type && content[type].viewOnce && !m.key.fromMe) {
          const buf = await grab(m)
          await sendMedia(sock, OWNER_JID, type, buf, `👁 View-once from ${sender}\n${content[type].caption || ''}`)
        }

        const body =
          content?.conversation ||
          content?.extendedTextMessage?.text ||
          content?.imageMessage?.caption ||
          content?.videoMessage?.caption ||
          ''

        // antilink: delete group-invite links from non-admins
        if (jid.endsWith('@g.us') && antilinkGroups.has(jid) && !isOwner && /chat\.whatsapp\.com\//i.test(body)) {
          const meta = await sock.groupMetadata(jid)
          const senderIsAdmin = meta.participants.some((p) => num(p.id) === sender && p.admin)
          if (!senderIsAdmin) {
            await sock.sendMessage(jid, { delete: m.key })
            continue
          }
        }

        if (!body.startsWith(PREFIX)) continue
        const [name, ...args] = body.slice(PREFIX.length).trim().split(/\s+/)
        const cmd = commands[name.toLowerCase()]
        if (!cmd) continue
        const ctx = content?.extendedTextMessage?.contextInfo
        await cmd({ sock, m, jid, args, text: args.join(' '), ctx, isOwner, content, sender })
      } catch (err) {
        console.error('handler error:', err.message)
      }
    }
  })
}

start()
