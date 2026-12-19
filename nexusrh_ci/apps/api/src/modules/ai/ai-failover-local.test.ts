/**
 * Bascule sur le modèle auto-hébergé quand le fournisseur externe ÉCHOUE.
 *
 * Constaté en production le 09/11/2026 sur SOTRA : l'assistante répondait
 * « Erreur IA », bandeau « Propulsé par Mistral AI », alors qu'un modèle
 * auto-hébergé était configuré. `selectChatProvider` ne regarde que
 * l'EXISTENCE d'une clé : une clé plateforme présente mais inopérante
 * (révoquée, expirée, quota épuisé) l'emportait sur le repli local, et le
 * masquait indéfiniment. Le repli était conditionné à l'absence de clé, jamais
 * à l'échec de l'appel.
 *
 * Trois propriétés tenues ici :
 *  1. un fournisseur externe qui échoue fait basculer sur le modèle local,
 *     plutôt que de rendre l'assistante muette ;
 *  2. la bascule ne se fait QUE si rien n'est encore parti au navigateur —
 *     après le premier mot, rejouer la requête collerait deux réponses bout à
 *     bout dans la même bulle ;
 *  3. la consommation n'est PAS imputée à la clé plateforme du fournisseur qui
 *     n'a rien répondu.
 *
 * Ce qui n'est PAS changé : l'ordre de préférence. Le modèle local reste le
 * dernier choix, jamais préféré à une clé qui fonctionne.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'

const { queryMock, anthropicStreamMock, mistralChatMock, usageMock, LOCAL } = vi.hoisted(() => ({
  queryMock: vi.fn(),
  anthropicStreamMock: vi.fn(),
  mistralChatMock: vi.fn(),
  usageMock: vi.fn(),
  // `vi.mock` est hissé au-dessus des déclarations : la config du modèle local
  // doit l'être aussi, sinon la factory la lit avant son initialisation.
  LOCAL: { apiUrl: 'http://lucie.nexusrh.svc:8000/v1', model: 'lucie-7b', apiKey: null as string | null, label: 'Lucie 7B' },
}))

vi.mock('pg', () => ({ Pool: vi.fn(function () { return { query: queryMock, end: vi.fn() } }) }))
vi.mock('../../services/redis.js', () => ({
  blacklistToken: vi.fn().mockResolvedValue(undefined),
  isTokenBlacklisted: vi.fn().mockResolvedValue(false),
}))
vi.mock('@anthropic-ai/sdk', () => ({
  default: vi.fn().mockImplementation(function () { return ({ messages: { stream: anthropicStreamMock } }) }),
}))
vi.mock('./ai-mistral-chat.js', () => ({ streamMistralChat: mistralChatMock }))


// Clé Claude PRÉSENTE (donc préférée) ET modèle local disponible : c'est la
// configuration exacte où le défaut se manifestait.
vi.mock('../../services/ai-credentials.service.js', () => ({
  resolveAiCreds: vi.fn().mockResolvedValue({
    claude:  { apiKey: 'sk-ant-morte', model: 'claude-sonnet-4', source: 'platform' },
    mistral: { apiKey: null, model: 'mistral-large', source: null },
    preferredProvider: 'claude',
  }),
  loadLocalModel: async () => LOCAL,
  localModel: () => LOCAL,
  // Fonction RÉELLE : elle choisit Claude, puisqu'une clé existe. C'est tout
  // le sujet — le repli ne doit plus dépendre d'elle seule.
  selectChatProvider: (c: { preferredProvider: string; claude: { apiKey: string | null }; mistral: { apiKey: string | null } }, local: unknown) =>
    (c.preferredProvider === 'mistral' && c.mistral.apiKey ? 'mistral'
      : c.preferredProvider === 'claude' && c.claude.apiKey ? 'claude'
      : c.mistral.apiKey ? 'mistral'
      : c.claude.apiKey ? 'claude'
      : local ? 'local' : null),
}))

vi.mock('../../config.js', () => ({
  config: {
    env: 'test',
    jwt: { secret: 'test-secret-minimum-32-characters-ok!', expiresIn: '1h' },
    database: { url: 'postgresql://test' },
    redis: { url: 'redis://localhost:6380' },
    ai: { apiKey: 'sk-ant-morte', model: 'claude-sonnet-4', maxTokens: 1024, temperature: 0.3 },
    mistral: { apiKey: '', model: 'mistral-large', apiUrl: 'https://api.mistral.ai/v1' },
    aiLocal: LOCAL,
  },
}))

import authPlugin from '../../plugins/auth.js'
import aiRoutes from './ai.routes.js'

let app: FastifyInstance

beforeAll(async () => {
  app = Fastify()
  await app.register(authPlugin)
  await app.register(aiRoutes, { prefix: '/ai' })
  await app.ready()
})
afterAll(async () => { await app.close() })

beforeEach(() => {
  queryMock.mockReset().mockResolvedValue({ rows: [] })
  anthropicStreamMock.mockReset()
  mistralChatMock.mockReset()
  usageMock.mockReset()
})

/**
 * Flux Anthropic en échec, fidèle au SDK : `messages.stream()` rend un
 * MessageStream SANS jamais rejeter à l'appel ; l'erreur d'API (401, 429…)
 * surgit à la première lecture. Un `mockRejectedValue` ne testait pas ce
 * chemin : il rendait une promesse, qui n'est pas itérable.
 */
function streamEnEchec(err: Error) {
  return {
    // La première lecture rejette, comme le SDK sur une erreur d’API.
    [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(err) }),
    finalMessage: vi.fn(),
  }
}

function token() {
  return app.jwt.sign({
    sub: 'u-admin', tenantId: 't1', schemaName: 'tenant_sotra', role: 'admin',
    email: 'admin@sotra.ci', firstName: 'Test', lastName: 'User', employeeId: null,
  })
}

const chat = () => app.inject({
  method: 'POST', url: '/ai/chat',
  headers: { authorization: `Bearer ${token()}` },
  payload: { messages: [{ role: 'user', content: 'Quel est le SMIG en Côte d’Ivoire ?' }] },
})

/** Réponse du modèle local, qui émet son texte via `onText`. */
function reponseLocale(texte: string) {
  return async (a: { onText: (t: string) => void }) => {
    a.onText(texte)
    return { usage: { input_tokens: 5, output_tokens: 9 }, stopReason: 'end_turn', toolsUsed: [], rounds: 0 }
  }
}

describe('Fournisseur externe en échec', () => {
  it('bascule sur le modèle auto-hébergé au lieu de rendre l’assistante muette', async () => {
    anthropicStreamMock.mockImplementation(() => streamEnEchec(new Error('401 Unauthorized')))
    mistralChatMock.mockImplementation(reponseLocale('Le SMIG ivoirien est de 75 000 FCFA.'))

    const res = await chat()
    expect(res.statusCode).toBe(200)
    expect(res.body).toContain('75 000 FCFA')
    expect(res.body).not.toContain('Erreur IA')
  })

  it('appelle bien le modèle LOCAL, pas une seconde fois le fournisseur externe', async () => {
    anthropicStreamMock.mockImplementation(() => streamEnEchec(new Error('429 quota dépassé')))
    mistralChatMock.mockImplementation(reponseLocale('ok'))

    await chat()
    expect(mistralChatMock).toHaveBeenCalledTimes(1)
    const a = mistralChatMock.mock.calls[0]![0] as { apiUrl: string; model: string }
    expect(a.apiUrl).toBe(LOCAL.apiUrl)
    expect(a.model).toBe(LOCAL.model)
  })

  it('n’impute PAS la consommation à la clé plateforme du fournisseur en échec', async () => {
    // Le modèle auto-hébergé tourne chez l'exploitant : il ne consomme aucun
    // quota facturé, et compter ses tokens sur la clé du super_admin
    // fausserait la refacturation.
    anthropicStreamMock.mockImplementation(() => streamEnEchec(new Error('401')))
    mistralChatMock.mockImplementation(reponseLocale('ok'))

    await chat()
    const inserts = queryMock.mock.calls
      .map((c) => String(c[0]))
      .filter((sql) => sql.includes('ai_usage'))
    expect(inserts).toHaveLength(0)
  })

  it('si le modèle local échoue AUSSI, l’erreur est dite, pas avalée', async () => {
    anthropicStreamMock.mockImplementation(() => streamEnEchec(new Error('401')))
    mistralChatMock.mockRejectedValue(new Error('ECONNREFUSED'))

    const res = await chat()
    expect(res.body).toContain('Erreur IA')
  })
})

describe('Bascule seulement avant le premier mot', () => {
  it('une panne EN COURS de réponse ne rejoue pas la requête', async () => {
    // Sinon deux réponses se colleraient bout à bout dans la même bulle, et le
    // lecteur n'aurait aucun moyen de voir où la première s'arrête.
    anthropicStreamMock.mockImplementation(() => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Le SMIG ' } }
        throw new Error('connexion coupée en plein flux')
      },
      finalMessage: vi.fn(),
    }))
    mistralChatMock.mockImplementation(reponseLocale('RÉPONSE LOCALE'))

    const res = await chat()
    expect(res.body).toContain('Le SMIG ')
    expect(res.body).toContain('Erreur IA')
    expect(mistralChatMock).not.toHaveBeenCalled()
    expect(res.body).not.toContain('RÉPONSE LOCALE')
  })
})

describe('Ce qui ne change pas', () => {
  it('une clé externe qui FONCTIONNE n’est jamais remplacée par le modèle local', async () => {
    // Le modèle auto-hébergé reste le dernier choix : basculer sans échec
    // dégraderait la qualité des réponses sans le dire à personne.
    anthropicStreamMock.mockImplementation(() => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Réponse Claude.' } }
      },
      finalMessage: vi.fn().mockResolvedValue({
        usage: { input_tokens: 10, output_tokens: 20 }, stop_reason: 'end_turn',
      }),
    }))

    const res = await chat()
    expect(res.body).toContain('Réponse Claude.')
    expect(mistralChatMock).not.toHaveBeenCalled()
  })
})

/**
 * Dire QUEL modèle a répondu, et s'il a pu lire les données du tenant.
 *
 * Constaté en production le 19/11/2026 sur SOTRA, compte admin : à la question
 * « combien d'employés actifs avons-nous ? » (84 au tableau de bord),
 * l'assistante a répondu qu'elle n'avait pas accès aux données internes, puis a
 * inventé « Nombre d'employés actifs = Masse salariale totale − Employés… ».
 * Le flux portait `toolsUsed: []` et `usage: 0/0`, et le bandeau annonçait
 * toujours « Propulsé par Mistral AI ».
 *
 * Deux causes cumulées :
 *  1. `/ai/status` ne teste que l'EXISTENCE d'une clé : après une bascule de
 *     secours, il continue d'annoncer le fournisseur externe. Le bandeau
 *     mentait sur l'auteur de la réponse.
 *  2. Le modèle de secours est servi par une API OpenAI-compatible qui IGNORE
 *     le bloc `tools` : il ne peut structurellement pas lire les données du
 *     tenant, et comble le vide en inventant.
 *
 * Le flux porte donc désormais le fournisseur réel et sa capacité à lire les
 * données, pour que l'écran puisse le dire au lieu de laisser passer une
 * réponse inventée pour un chiffre maison.
 */
describe('Le flux annonce le modèle qui a réellement répondu', () => {
  /** Dernier événement `done` du flux SSE. */
  function evenementFinal(corps: string): Record<string, unknown> {
    const ligne = corps.split('\n').filter(l => l.startsWith('data: ') && l.includes('"done"')).pop()
    if (!ligne) throw new Error('aucun événement de fin dans le flux')
    return JSON.parse(ligne.slice(6)) as Record<string, unknown>
  }

  it('nomme le modèle de secours — pas le fournisseur externe en échec', async () => {
    anthropicStreamMock.mockImplementation(() => streamEnEchec(new Error('429 quota dépassé')))
    mistralChatMock.mockImplementation(reponseLocale('Le SMIG ivoirien est de 75 000 FCFA.'))

    const fin = evenementFinal((await chat()).body)
    expect(fin.provider).toBe('local')
    expect(fin.providerLabel).toBe(LOCAL.label)
  })

  it('signale une réponse dont les données du tenant N’ONT PAS pu être lues', async () => {
    anthropicStreamMock.mockImplementation(() => streamEnEchec(new Error('429 quota dépassé')))
    mistralChatMock.mockImplementation(reponseLocale('réponse générale'))
    // Base injoignable : la lecture directe ne ramène rien, et le modèle de
    // secours n'appelle pas d'outil. La réponse n'est donc fondée sur AUCUN
    // chiffre du tenant — c'est le seul cas qui justifie encore l'avertissement.
    queryMock.mockReset().mockRejectedValue(new Error('base injoignable'))

    const fin = evenementFinal((await chat()).body)
    expect(fin.toolsSupported).toBe(false)
    expect(fin.toolsUsed).toEqual([])
  })

  it('n’affuble PAS d’avertissement une réponse d’un fournisseur qui lit les données', async () => {
    anthropicStreamMock.mockImplementation(() => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'content_block_delta', delta: { type: 'text_delta', text: '84 employés actifs.' } }
      },
      finalMessage: vi.fn().mockResolvedValue({
        usage: { input_tokens: 10, output_tokens: 20 }, stop_reason: 'end_turn',
      }),
    }))

    const fin = evenementFinal((await chat()).body)
    expect(fin.provider).toBe('claude')
    expect(fin.toolsSupported).toBe(true)
  })
})

/**
 * Le modèle de secours doit répondre AVEC les chiffres du tenant.
 *
 * Correction du constat du 19/11/2026. Les outils de lecture existent et
 * interrogent bien la base (SQL cadré par rôle et périmètre filiale) — mais ils
 * ne partent que si le modèle émet un `tool_call`. Le serveur llama.cpp du
 * modèle de secours IGNORE le bloc `tools` : le déclencheur ne se produisait
 * jamais. La base était accessible, personne ne l'interrogeait, et le modèle
 * inventait (« effectif actif = masse salariale totale − employés »).
 *
 * Le serveur lit donc les données lui-même et les met sous les yeux du modèle.
 */
describe('Lecture directe des données pour le modèle de secours', () => {
  function evenementFinal(corps: string): Record<string, unknown> {
    const ligne = corps.split('\n').filter(l => l.startsWith('data: ') && l.includes('"done"')).pop()
    if (!ligne) throw new Error('aucun événement de fin dans le flux')
    return JSON.parse(ligne.slice(6)) as Record<string, unknown>
  }

  beforeEach(() => {
    anthropicStreamMock.mockImplementation(() => streamEnEchec(new Error('429 quota dépassé')))
    // Les outils lisent la base : on sert un effectif identifiable.
    queryMock.mockReset().mockResolvedValue({ rows: [{ count: '84', total: '84', status: 'closed', month: '2026-10' }] })
  })

  it('met les chiffres du tenant dans le contexte envoyé au modèle', async () => {
    mistralChatMock.mockImplementation(reponseLocale('84 employés actifs.'))

    await chat()
    const envoye = mistralChatMock.mock.calls[0]![0] as { systemPrompt: string }
    expect(envoye.systemPrompt).toContain("DONNÉES DE L'ENTREPRISE")
    expect(envoye.systemPrompt).toContain('get_headcount')
    // L'interdiction d'inventer accompagne les chiffres : sans elle, un petit
    // modèle complète volontiers les trous.
    expect(envoye.systemPrompt).toMatch(/N'invente jamais/)
  })

  it('compte ces données comme consultées, et n’avertit donc plus', async () => {
    mistralChatMock.mockImplementation(reponseLocale('84 employés actifs.'))

    const fin = evenementFinal((await chat()).body)
    expect(fin.toolsUsed).toContain('get_headcount')
    // L'avertissement « réponse non fondée sur vos données » n'a plus lieu
    // d'être : les chiffres ont bien été lus dans NexusRH.
    expect(fin.toolsSupported).toBe(true)
  })

  it('n’injecte RIEN pour un fournisseur externe, qui appelle les outils lui-même', async () => {
    // Vers un fournisseur externe, l'appel à la demande n'envoie que ce dont la
    // question a besoin : injecter d'office exporterait des données du tenant
    // hors de l'infrastructure sans nécessité.
    anthropicStreamMock.mockImplementation(() => ({
      async *[Symbol.asyncIterator]() {
        yield { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Réponse Claude.' } }
      },
      finalMessage: vi.fn().mockResolvedValue({
        usage: { input_tokens: 10, output_tokens: 20 }, stop_reason: 'end_turn',
      }),
    }))

    await chat()
    const envoye = anthropicStreamMock.mock.calls[0]![0] as { system: string }
    expect(envoye.system).not.toContain("DONNÉES DE L'ENTREPRISE")
  })
})

/**
 * Le flux doit s'OUVRIR tout de suite, sans attendre le premier mot du modèle.
 *
 * Constaté en production le 19/11/2026, juste après la mise en service de la
 * lecture directe : l'assistante affichait « Erreur IA », et l'appel à
 * `/api/ai/chat` tombait en 504 Gateway Time-out de nginx à 30,1 s.
 *
 * `reply.raw.writeHead()` n'écrit RIEN sur la socket en Node : les en-têtes ne
 * partent qu'au premier `write()`. Tant que le modèle n'avait pas produit son
 * premier mot, la passerelle ne voyait aucun octet et coupait. L'instantané des
 * données allonge le prompt du modèle de secours, donc son temps de première
 * réponse : ce qui passait de justesse est passé au-dessus du seuil.
 *
 * Deux propriétés tenues ici, indépendantes de la vitesse du modèle :
 *  1. un commentaire SSE part AVANT l'appel au modèle, ce qui pousse les
 *     en-têtes sur la socket ;
 *  2. `X-Accel-Buffering: no`, sans quoi nginx accumulerait le flux au lieu de
 *     le relayer au fil de l'eau.
 *
 * Le commentaire n'est pas une ligne `data:` : l'écran l'ignore, et il ne vaut
 * pas émission de texte — une bascule de secours reste donc possible après lui.
 */
describe('Ouverture immédiate du flux', () => {
  beforeEach(() => {
    anthropicStreamMock.mockImplementation(() => streamEnEchec(new Error('429 quota dépassé')))
    queryMock.mockReset().mockResolvedValue({ rows: [{ count: '84', total: '84', status: 'closed', month: '2026-10' }] })
  })

  it('demande à la passerelle de ne pas accumuler le flux', async () => {
    mistralChatMock.mockImplementation(reponseLocale('84 employés actifs.'))

    const res = await chat()
    expect(res.headers['x-accel-buffering']).toBe('no')
  })

  it('écrit sur la socket même quand le modèle ne répond JAMAIS', async () => {
    // Le cas qui coupait en production : aucun mot ne sort du modèle, donc
    // sans écriture préalable la passerelle n'aurait vu aucun octet. Ici le
    // modèle échoue — le commentaire d'ouverture doit tout de même être parti,
    // et précéder la première trame de données.
    mistralChatMock.mockRejectedValue(new Error('délai dépassé côté modèle'))

    const res = await chat()
    expect(res.body.startsWith(':')).toBe(true)
    expect(res.body.indexOf(':')).toBeLessThan(res.body.indexOf('data: '))
  })

  it('n’émet pas de ligne de données que l’écran prendrait pour une réponse', async () => {
    mistralChatMock.mockImplementation(reponseLocale('84 employés actifs.'))

    const res = await chat()
    const premiere = res.body.split('\n')[0]!
    expect(premiere.startsWith('data: ')).toBe(false)
    expect(premiere.startsWith(':')).toBe(true)
  })
})

/**
 * Le flux doit RESTER ouvert pendant que le modèle réfléchit.
 *
 * Suite du constat du 19/11/2026. Ouvrir le flux tout de suite a bien réglé
 * l'attente des en-têtes (premier octet en 93 ms au lieu d'une coupure), mais
 * l'appel tombait toujours en erreur réseau à 30,1 s, sans aucune trame reçue.
 *
 * Le délai de la passerelle ne s'applique pas qu'au premier octet : il
 * s'applique ENTRE DEUX LECTURES. Le modèle de secours met plus de 30 s à
 * produire son premier mot sur un prompt portant l'instantané des données —
 * pendant ce temps rien ne circule, et nginx coupe.
 *
 * Un commentaire SSE est donc émis périodiquement tant que le modèle n'a pas
 * répondu. C'est la pratique courante du protocole : l'écran l'ignore, il ne
 * vaut pas texte émis, et il ne dépend d'aucun réglage d'infrastructure.
 */
describe('Maintien du flux pendant la réflexion du modèle', () => {
  beforeEach(() => {
    anthropicStreamMock.mockImplementation(() => streamEnEchec(new Error('429 quota dépassé')))
    queryMock.mockReset().mockResolvedValue({ rows: [{ count: '84', total: '84', status: 'closed', month: '2026-10' }] })
  })

  afterEach(() => { vi.useRealTimers() })

  it('émet un signe de vie tant que le modèle n’a pas répondu', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    let liberer!: () => void
    let entre!: () => void
    const reflexion = new Promise<void>(r => { liberer = r })
    // Le minuteur n'existe qu'une fois le flux ouvert : avancer l'horloge
    // avant que le handler n'y soit arrivé ne déclencherait rien.
    const modeleAppele = new Promise<void>(r => { entre = r })
    mistralChatMock.mockImplementation(async (a: { onText: (t: string) => void }) => {
      entre()
      await reflexion
      a.onText('84 employés actifs.')
      return { usage: { input_tokens: 5, output_tokens: 9 }, stopReason: 'end_turn', toolsUsed: [], rounds: 0 }
    })

    const promesse = chat()
    await modeleAppele
    // Bien au-delà du délai de lecture de la passerelle (30 s) : sans signe de
    // vie, la connexion serait coupée avant le premier mot du modèle.
    await vi.advanceTimersByTimeAsync(45_000)
    liberer()
    const res = await promesse

    const signes = res.body.split('\n').filter(l => l.startsWith(':')).length
    expect(signes).toBeGreaterThan(1)
  })

  it('arrête le signe de vie une fois la réponse terminée', async () => {
    // Sinon le minuteur survivrait à la requête et écrirait sur un flux clos.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    mistralChatMock.mockImplementation(reponseLocale('84 employés actifs.'))

    await chat()
    expect(vi.getTimerCount()).toBe(0)
  })
})
