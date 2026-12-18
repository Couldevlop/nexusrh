import nodemailer, { type Transporter } from 'nodemailer'
import { config } from '../config.js'
import { assertSafeSmtpHost } from '@nexusrhci/shared/ssrf-guard'

// Création PARESSEUSE du transporter : on ne lit `config.smtp` qu'au premier
// envoi réel, jamais à l'import du module. Évite tout effet de bord à
// l'import (Clean Architecture) — un module qui importe email.ts (ex.
// settings.routes) ne dépend plus de la présence de config.smtp au chargement,
// ce qui casserait notamment les tests qui mockent une config partielle.
// Bornes de temps SMTP (disponibilité) : un serveur injoignable/lent ne doit
// JAMAIS suspendre une requête HTTP (création d'utilisateur…) au-delà du
// timeout du proxy — l'envoi échoue proprement et `emailSent: false` le signale.
const SMTP_TIMEOUTS = {
  connectionTimeout: 10_000,
  greetingTimeout: 10_000,
  socketTimeout: 20_000,
} as const

// OWASP A02 — TLS strict en production (protège les credentials SMTP du MITM),
// certificats auto-signés tolérés uniquement en dev/test (smtp4dev, mailhog).
// Même politique que le worker (apps/worker/src/jobs/email.ts).
const SMTP_TLS = {
  rejectUnauthorized: config.env === 'production',
  minVersion: 'TLSv1.2',
} as const

let _transporter: Transporter | null = null
function getTransporter(): Transporter {
  if (!_transporter) {
    _transporter = nodemailer.createTransport({
      host: config.smtp.host,
      port: config.smtp.port,
      secure: config.smtp.secure,
      auth: config.smtp.user ? { user: config.smtp.user, pass: config.smtp.pass } : undefined,
      requireTLS: config.smtp.host === 'smtp.gmail.com',
      tls: SMTP_TLS,
      ...SMTP_TIMEOUTS,
    })
  }
  return _transporter
}

// Configuration SMTP propre à un tenant (option C). Le mot de passe est déjà
// déchiffré par l'appelant (settings.routes) avant d'arriver ici.
export interface TenantSmtp {
  host: string
  port: number
  secure: boolean
  user?: string | null
  pass?: string | null
}

/**
 * Transporteur à utiliser pour un envoi : celui du TENANT si une config SMTP est
 * fournie (envoi via le serveur de la société), sinon le transporteur plateforme.
 * Non mis en cache : createTransport est synchrone et ne se connecte qu'à
 * l'envoi — éviter le cache élimine tout risque de credentials périmés.
 */
function transporterFor(smtp?: TenantSmtp | null): Transporter {
  if (!smtp?.host) return getTransporter()
  return nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    auth: smtp.user ? { user: smtp.user, pass: smtp.pass ?? '' } : undefined,
    requireTLS: smtp.port === 587 && !smtp.secure,
    tls: SMTP_TLS,
    ...SMTP_TIMEOUTS,
  })
}

/**
 * Défense en profondeur anti-SSRF (OWASP A10) sur le SMTP TENANT. La validation
 * primaire se fait à l'écriture (PUT /settings/email), mais des configs SMTP ont
 * pu être stockées AVANT l'introduction de la garde : on re-valide donc l'hôte
 * juste avant chaque envoi via un SMTP tenant. Le SMTP PLATEFORME (smtp absent)
 * est de confiance et n'est jamais bloqué. Lève SsrfBlockedError si l'hôte
 * résout vers le réseau interne.
 */
async function assertTenantSmtpSafe(smtp?: TenantSmtp | null): Promise<void> {
  if (smtp?.host) await assertSafeSmtpHost(smtp.host)
}

// En-tête de marque : affiche le LOGO uploadé (URL absolue servie par
// /public/brand/:id) s'il est fourni, sinon les initiales colorées (fallback).
// L'URL doit être absolue et publiquement accessible pour s'afficher dans les
// clients mail (Gmail/Outlook bloquent les data: URLs).
function brandHeader(name: string, subtitle: string, primaryColor: string, logoUrl?: string | null): string {
  const badge = logoUrl
    ? `<img src="${logoUrl}" alt="${name}" width="48" height="48" style="width:48px;height:48px;border-radius:10px;object-fit:contain;background:#fff;display:block;" />`
    : `<div style="width:48px;height:48px;background:rgba(255,255,255,0.2);border-radius:10px;display:inline-flex;align-items:center;justify-content:center;font-weight:800;font-size:20px;color:#fff;">${name.slice(0, 2).toUpperCase()}</div>`
  return `
            <td style="background:${primaryColor};padding:32px 40px;text-align:center;">
              <div style="display:inline-flex;align-items:center;gap:12px;">
                ${badge}
                <div style="text-align:left;">
                  <p style="margin:0;font-size:20px;font-weight:700;color:#fff;">${name}</p>
                  <p style="margin:0;font-size:13px;color:rgba(255,255,255,0.8);">${subtitle}</p>
                </div>
              </div>
            </td>`
}

export async function sendWelcomeTenantEmail(params: {
  to: string
  firstName: string
  lastName: string
  tenantName: string
  tenantCity: string
  primaryColor: string
  loginUrl: string
  tempPassword: string
  plan: string
  logoUrl?: string | null
  from?: string | null
  replyTo?: string | null
  /**
   * SMTP propre à l'expéditeur (option C / cabinet créateur) — si fourni, l'email
   * part via CE serveur (From aligné au domaine → meilleure délivrabilité). Absent
   * → repli sur le SMTP plateforme (comportement historique inchangé). À la
   * création d'un tenant, le NOUVEAU tenant n'a pas encore configuré son SMTP : le
   * repli plateforme reste donc légitime tant qu'aucun smtp n'est passé ici.
   */
  smtp?: TenantSmtp | null
}): Promise<void> {
  const { to, firstName, lastName, tenantName, tenantCity, primaryColor, loginUrl, tempPassword, plan, logoUrl, from, replyTo, smtp } = params

  const html = `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Bienvenue sur NexusRH</title>
</head>
<body style="margin:0;padding:0;background:#f4f4f5;font-family:'Segoe UI',Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;padding:40px 0;">
    <tr>
      <td align="center">
        <table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.08);">

          <!-- Header -->
          <tr>${brandHeader(tenantName, `${tenantCity} · NexusRH`, primaryColor, logoUrl)}
          </tr>

          <!-- Body -->
          <tr>
            <td style="padding:40px;">
              <p style="margin:0 0 8px;font-size:13px;color:#6b7280;text-transform:uppercase;letter-spacing:1px;font-weight:600;">BIENVENUE</p>
              <h1 style="margin:0 0 16px;font-size:26px;font-weight:700;color:#111827;">
                Bonjour ${firstName} ${lastName} 👋
              </h1>
              <p style="margin:0 0 24px;font-size:16px;color:#374151;line-height:1.6;">
                Votre espace <strong>NexusRH</strong> pour <strong>${tenantName}</strong> est prêt.
                Vous êtes maintenant administrateur de votre organisation sur la plateforme.
              </p>

              <!-- Credentials box -->
              <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:24px;margin-bottom:28px;">
                <p style="margin:0 0 16px;font-size:14px;font-weight:600;color:#374151;">Vos identifiants de connexion</p>
                <table width="100%" cellpadding="0" cellspacing="0">
                  <tr>
                    <td style="padding:8px 0;border-bottom:1px solid #e2e8f0;">
                      <span style="font-size:13px;color:#6b7280;">Adresse email</span>
                    </td>
                    <td style="padding:8px 0;border-bottom:1px solid #e2e8f0;text-align:right;">
                      <span style="font-size:13px;font-weight:600;color:#111827;">${to}</span>
                    </td>
                  </tr>
                  <tr>
                    <td style="padding:8px 0 0;">
                      <span style="font-size:13px;color:#6b7280;">Mot de passe temporaire</span>
                    </td>
                    <td style="padding:8px 0 0;text-align:right;">
                      <code style="font-size:15px;font-weight:700;color:${primaryColor};background:${primaryColor}15;padding:4px 10px;border-radius:6px;letter-spacing:1px;">${tempPassword}</code>
                    </td>
                  </tr>
                </table>
              </div>

              <!-- Plan badge -->
              <div style="background:${primaryColor}12;border:1px solid ${primaryColor}30;border-radius:8px;padding:12px 16px;margin-bottom:28px;display:flex;align-items:center;gap:8px;">
                <span style="font-size:13px;color:${primaryColor};font-weight:600;">Plan ${plan.charAt(0).toUpperCase() + plan.slice(1)}</span>
                <span style="font-size:13px;color:#6b7280;">— Accès complet à toutes les fonctionnalités RH CI</span>
              </div>

              <!-- CTA -->
              <div style="text-align:center;margin-bottom:32px;">
                <a href="${loginUrl}" style="display:inline-block;background:${primaryColor};color:#fff;text-decoration:none;padding:14px 36px;border-radius:8px;font-size:16px;font-weight:600;letter-spacing:0.3px;">
                  Accéder à mon espace →
                </a>
              </div>

              <!-- Security note -->
              <div style="background:#fef3c7;border:1px solid #fde68a;border-radius:8px;padding:12px 16px;">
                <p style="margin:0;font-size:13px;color:#92400e;">
                  🔒 <strong>Sécurité :</strong> Changez votre mot de passe dès votre première connexion dans <em>Mon profil → Sécurité</em>.
                </p>
              </div>
            </td>
          </tr>

          <!-- Features -->
          <tr>
            <td style="padding:0 40px 32px;">
              <p style="margin:0 0 16px;font-size:14px;font-weight:600;color:#374151;">Ce que vous pouvez faire dès maintenant :</p>
              <table width="100%" cellpadding="0" cellspacing="0">
                ${[
                  ['👤', 'Ajouter vos employés et gérer les contrats OHADA'],
                  ['💰', 'Lancer votre premier calcul de paie (CNPS 2024 + ITS/DGI)'],
                  ['📱', 'Configurer le paiement Mobile Money (Wave, MTN, Orange)'],
                  ['📊', 'Générer vos déclarations CNPS et DISA'],
                  ['🤖', 'Utiliser l\'assistant IA calibré droit social ivoirien'],
                ].map(([icon, text]) => `
                <tr>
                  <td style="padding:6px 0;vertical-align:top;width:28px;">
                    <span style="font-size:16px;">${icon}</span>
                  </td>
                  <td style="padding:6px 0;">
                    <span style="font-size:14px;color:#374151;">${text}</span>
                  </td>
                </tr>`).join('')}
              </table>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:24px 40px;text-align:center;">
              <p style="margin:0 0 8px;font-size:13px;color:#6b7280;">
                Une question ? Contactez notre support
              </p>
              <p style="margin:0;font-size:13px;">
                <a href="https://wa.me/2250749439203" style="color:${primaryColor};text-decoration:none;font-weight:600;">WhatsApp +225 07 49 43 92 03</a>
                &nbsp;·&nbsp;
                <a href="mailto:waopron@openlabconsulting.com" style="color:${primaryColor};text-decoration:none;font-weight:600;">waopron@openlabconsulting.com</a>
              </p>
              <p style="margin:16px 0 0;font-size:11px;color:#9ca3af;">
                OpenLab Consulting · Cocody, Rivièra Faya Lauriers 8, Abidjan · Côte d'Ivoire
              </p>
              <p style="margin:4px 0 0;font-size:11px;color:#9ca3af;">
                NexusRH — Propulsé par Claude AI (Anthropic)
              </p>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`

  await assertTenantSmtpSafe(smtp)
  await transporterFor(smtp).sendMail({
    // From : adresse explicite (cabinet) si fournie, sinon le compte SMTP
    // authentifié quand un smtp dédié est passé (alignement domaine →
    // délivrabilité), sinon l'expéditeur plateforme (repli historique).
    from: from || smtp?.user || config.smtp.from,
    ...(replyTo ? { replyTo } : {}),
    to,
    subject: `🎉 Votre espace NexusRH est prêt — ${tenantName}`,
    html,
    text: `Bonjour ${firstName},\n\nVotre espace NexusRH pour ${tenantName} est prêt.\n\nEmail : ${to}\nMot de passe temporaire : ${tempPassword}\n\nConnectez-vous sur : ${loginUrl}\n\nOpenLab Consulting — waopron@openlabconsulting.com`,
  })
}

export async function sendEmployeeWelcomeEmail(params: {
  to: string; firstName: string; lastName: string
  tenantName: string; primaryColor: string; loginUrl: string; tempPassword: string
  logoUrl?: string | null; from?: string | null; replyTo?: string | null
  /** SMTP propre au tenant (option C) — si absent, envoi via le SMTP plateforme. */
  smtp?: TenantSmtp | null
}): Promise<void> {
  const { to, firstName, lastName, tenantName, primaryColor, loginUrl, tempPassword, logoUrl, from, replyTo, smtp } = params
  const html = `<!DOCTYPE html>
<html lang="fr"><head><meta charset="UTF-8"></head>
<body style="margin:0;padding:0;background:#f4f4f5;font-family:'Segoe UI',Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;padding:32px 0;">
  <tr><td align="center">
    <table width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 4px 20px rgba(0,0,0,0.08);">
      <tr>${brandHeader(tenantName, 'NexusRH — Espace employé', primaryColor, logoUrl)}</tr>
      <tr><td style="padding:32px;">
        <h2 style="margin:0 0 12px;font-size:22px;color:#111;">Bonjour ${firstName} ${lastName} 👋</h2>
        <p style="margin:0 0 24px;font-size:15px;color:#374151;line-height:1.6;">
          Votre compte <strong>NexusRH</strong> a été créé. Accédez à votre espace employé pour consulter vos bulletins de paie, gérer vos absences et vos notes de frais.
        </p>
        <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:20px;margin-bottom:24px;">
          <p style="margin:0 0 12px;font-weight:600;font-size:14px;color:#374151;">Vos identifiants</p>
          <p style="margin:0 0 6px;font-size:13px;color:#6b7280;">Email : <strong style="color:#111;">${to}</strong></p>
          <p style="margin:0;font-size:13px;color:#6b7280;">Mot de passe temporaire : <code style="background:${primaryColor}15;color:${primaryColor};font-size:15px;font-weight:700;padding:3px 10px;border-radius:6px;">${tempPassword}</code></p>
        </div>
        <div style="background:#fef3c7;border:1px solid #fde68a;border-radius:8px;padding:12px 16px;margin-bottom:24px;">
          <p style="margin:0;font-size:13px;color:#92400e;">🔒 <strong>Important :</strong> Vous devrez changer ce mot de passe lors de votre première connexion.</p>
        </div>
        <div style="text-align:center;">
          <a href="${loginUrl}" style="display:inline-block;background:${primaryColor};color:#fff;text-decoration:none;padding:13px 32px;border-radius:8px;font-size:15px;font-weight:600;">
            Accéder à mon espace →
          </a>
        </div>
      </td></tr>
      <tr><td style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:16px 32px;text-align:center;">
        <p style="margin:0;font-size:12px;color:#9ca3af;">OpenLab Consulting · waopron@openlabconsulting.com · +225 07 49 43 92 03</p>
      </td></tr>
    </table>
  </td></tr>
</table>
</body></html>`

  await assertTenantSmtpSafe(smtp)
  await transporterFor(smtp).sendMail({
    // From : adresse choisie par le tenant si fournie, sinon le compte SMTP
    // tenant authentifié (alignement domaine → délivrabilité), sinon plateforme.
    from: from || smtp?.user || config.smtp.from,
    ...(replyTo ? { replyTo } : {}),
    to,
    subject: `Votre accès NexusRH — ${tenantName}`,
    html,
    text: `Bonjour ${firstName},\nVotre compte a été créé.\nEmail : ${to}\nMot de passe temporaire : ${tempPassword}\nConnexion : ${loginUrl}\nVous devrez changer ce mot de passe à la première connexion.`,
  })
}

// Email de bienvenue d'un CABINET de recrutement (envoyé au 1er owner par le
// super_admin). Expéditeur = OpenLab par défaut (config.smtp.from).
export async function sendWelcomeAgencyEmail(params: {
  to: string
  firstName: string
  lastName: string
  agencyName: string
  primaryColor: string
  loginUrl: string
  tempPassword: string
  logoUrl?: string | null
}): Promise<void> {
  const { to, firstName, lastName, agencyName, primaryColor, loginUrl, tempPassword, logoUrl } = params
  const html = `<!DOCTYPE html>
<html lang="fr"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
<body style="margin:0;padding:0;background:#f4f4f5;font-family:'Segoe UI',Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;padding:40px 0;">
  <tr><td align="center">
    <table width="600" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.08);">
      <tr>${brandHeader(agencyName, 'Cabinet de recrutement · NexusRH', primaryColor, logoUrl)}</tr>
      <tr><td style="padding:40px;">
        <p style="margin:0 0 8px;font-size:13px;color:#6b7280;text-transform:uppercase;letter-spacing:1px;font-weight:600;">BIENVENUE</p>
        <h1 style="margin:0 0 16px;font-size:26px;font-weight:700;color:#111827;">Bonjour ${firstName} ${lastName} 👋</h1>
        <p style="margin:0 0 24px;font-size:16px;color:#374151;line-height:1.6;">
          Votre cabinet <strong>${agencyName}</strong> est désormais actif sur <strong>NexusRH</strong>.
          Vous pouvez gérer vos entreprises clientes, inviter vos recruteurs et piloter le recrutement.
        </p>
        <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:24px;margin-bottom:28px;">
          <p style="margin:0 0 16px;font-size:14px;font-weight:600;color:#374151;">Vos identifiants de connexion</p>
          <p style="margin:0 0 6px;font-size:13px;color:#6b7280;">Email : <strong style="color:#111;">${to}</strong></p>
          <p style="margin:0;font-size:13px;color:#6b7280;">Mot de passe temporaire : <code style="background:${primaryColor}15;color:${primaryColor};font-size:15px;font-weight:700;padding:3px 10px;border-radius:6px;">${tempPassword}</code></p>
        </div>
        <div style="text-align:center;margin-bottom:28px;">
          <a href="${loginUrl}" style="display:inline-block;background:${primaryColor};color:#fff;text-decoration:none;padding:14px 36px;border-radius:8px;font-size:16px;font-weight:600;">Accéder à mon cabinet →</a>
        </div>
        <div style="background:#fef3c7;border:1px solid #fde68a;border-radius:8px;padding:12px 16px;">
          <p style="margin:0;font-size:13px;color:#92400e;">🔒 <strong>Sécurité :</strong> changez ce mot de passe dès votre première connexion.</p>
        </div>
      </td></tr>
      <tr><td style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:24px 40px;text-align:center;">
        <p style="margin:0;font-size:11px;color:#9ca3af;">OpenLab Consulting · Abidjan · NexusRH</p>
      </td></tr>
    </table>
  </td></tr>
</table>
</body></html>`

  await getTransporter().sendMail({
    from: config.smtp.from,
    to,
    subject: `🎉 Votre cabinet est actif sur NexusRH — ${agencyName}`,
    html,
    text: `Bonjour ${firstName},\n\nVotre cabinet ${agencyName} est actif sur NexusRH.\n\nEmail : ${to}\nMot de passe temporaire : ${tempPassword}\n\nConnectez-vous sur : ${loginUrl}\n\nOpenLab Consulting`,
  })
}

export async function sendPasswordResetEmail(params: {
  to: string
  firstName: string
  tempPassword: string
  loginUrl: string
  tenantName: string
  primaryColor: string
  tenantCity?: string | null
}): Promise<void> {
  const { to, firstName, tempPassword, loginUrl, tenantName, primaryColor, tenantCity } = params

  const html = `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Réinitialisation de votre mot de passe — NexusRH</title>
</head>
<body style="margin:0;padding:0;background:#f4f4f5;font-family:'Segoe UI',Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;padding:40px 0;">
    <tr>
      <td align="center">
        <table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.08);">

          <!-- Header -->
          <tr>
            <td style="background:${primaryColor};padding:32px 40px;text-align:center;">
              <div style="display:inline-flex;align-items:center;gap:12px;">
                <div style="width:48px;height:48px;background:rgba(255,255,255,0.2);border-radius:10px;display:inline-flex;align-items:center;justify-content:center;font-weight:800;font-size:20px;color:#fff;">
                  ${tenantName.slice(0, 2).toUpperCase()}
                </div>
                <div style="text-align:left;">
                  <p style="margin:0;font-size:20px;font-weight:700;color:#fff;">${tenantName}</p>
                  <p style="margin:0;font-size:13px;color:rgba(255,255,255,0.8);">${tenantCity ? `${tenantCity} · ` : ''}NexusRH</p>
                </div>
              </div>
            </td>
          </tr>

          <!-- Body -->
          <tr>
            <td style="padding:40px;">
              <p style="margin:0 0 8px;font-size:13px;color:#6b7280;text-transform:uppercase;letter-spacing:1px;font-weight:600;">RÉINITIALISATION</p>
              <h1 style="margin:0 0 16px;font-size:26px;font-weight:700;color:#111827;">
                Bonjour ${firstName} 🔑
              </h1>
              <p style="margin:0 0 24px;font-size:16px;color:#374151;line-height:1.6;">
                Le mot de passe de votre compte administrateur sur <strong>${tenantName}</strong> a été réinitialisé.
                Utilisez le mot de passe temporaire ci-dessous pour vous reconnecter.
              </p>

              <!-- Credentials box -->
              <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:24px;margin-bottom:28px;">
                <p style="margin:0 0 16px;font-size:14px;font-weight:600;color:#374151;">Vos nouveaux identifiants</p>
                <table width="100%" cellpadding="0" cellspacing="0">
                  <tr>
                    <td style="padding:8px 0;border-bottom:1px solid #e2e8f0;">
                      <span style="font-size:13px;color:#6b7280;">Adresse email</span>
                    </td>
                    <td style="padding:8px 0;border-bottom:1px solid #e2e8f0;text-align:right;">
                      <span style="font-size:13px;font-weight:600;color:#111827;">${to}</span>
                    </td>
                  </tr>
                  <tr>
                    <td style="padding:8px 0 0;">
                      <span style="font-size:13px;color:#6b7280;">Mot de passe temporaire</span>
                    </td>
                    <td style="padding:8px 0 0;text-align:right;">
                      <code style="font-size:15px;font-weight:700;color:${primaryColor};background:${primaryColor}15;padding:4px 10px;border-radius:6px;letter-spacing:1px;">${tempPassword}</code>
                    </td>
                  </tr>
                </table>
              </div>

              <!-- CTA -->
              <div style="text-align:center;margin-bottom:32px;">
                <a href="${loginUrl}" style="display:inline-block;background:${primaryColor};color:#fff;text-decoration:none;padding:14px 36px;border-radius:8px;font-size:16px;font-weight:600;letter-spacing:0.3px;">
                  Se connecter maintenant →
                </a>
              </div>

              <!-- Security note -->
              <div style="background:#fef3c7;border:1px solid #fde68a;border-radius:8px;padding:12px 16px;margin-bottom:16px;">
                <p style="margin:0;font-size:13px;color:#92400e;">
                  🔒 <strong>Sécurité :</strong> Changez ce mot de passe temporaire dès votre prochaine connexion dans <em>Mon profil → Sécurité</em>.
                </p>
              </div>

              <!-- Warning if not you -->
              <div style="background:#fee2e2;border:1px solid #fecaca;border-radius:8px;padding:12px 16px;">
                <p style="margin:0;font-size:13px;color:#991b1b;">
                  ⚠️ Vous n'êtes pas à l'origine de cette demande ? Contactez immédiatement le support OpenLab via WhatsApp ou email.
                </p>
              </div>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="background:#f8fafc;border-top:1px solid #e2e8f0;padding:24px 40px;text-align:center;">
              <p style="margin:0 0 8px;font-size:13px;color:#6b7280;">
                Une question ? Contactez notre support
              </p>
              <p style="margin:0;font-size:13px;">
                <a href="https://wa.me/2250749439203" style="color:${primaryColor};text-decoration:none;font-weight:600;">WhatsApp +225 07 49 43 92 03</a>
                &nbsp;·&nbsp;
                <a href="mailto:waopron@openlabconsulting.com" style="color:${primaryColor};text-decoration:none;font-weight:600;">waopron@openlabconsulting.com</a>
              </p>
              <p style="margin:16px 0 0;font-size:11px;color:#9ca3af;">
                OpenLab Consulting · Cocody, Rivièra Faya Lauriers 8, Abidjan · Côte d'Ivoire
              </p>
              <p style="margin:4px 0 0;font-size:11px;color:#9ca3af;">
                NexusRH — La RH Intelligente, au service de l'Afrique qui avance
              </p>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`

  await getTransporter().sendMail({
    from: config.smtp.from,
    to,
    subject: `🔑 Réinitialisation de votre mot de passe — ${tenantName}`,
    html,
    text: `Bonjour ${firstName},\n\nLe mot de passe de votre compte administrateur sur ${tenantName} a été réinitialisé.\n\nEmail : ${to}\nMot de passe temporaire : ${tempPassword}\n\nConnectez-vous sur : ${loginUrl}\n\nChangez ce mot de passe dès votre prochaine connexion.\n\nOpenLab Consulting — waopron@openlabconsulting.com`,
  })
}

/**
 * Self-service forgot-password : envoie un LIEN magique (avec token unique-use,
 * TTL 15 min) que l'utilisateur clique pour ouvrir /reset-password?token=...
 *
 * À distinguer de sendPasswordResetEmail() ci-dessus qui envoie un MOT DE PASSE
 * TEMPORAIRE généré côté serveur (utilisé par le reset administratif super_admin).
 */
export async function sendPasswordResetLinkEmail(params: {
  to: string
  firstName: string
  resetUrl: string         // ex: https://nexusrh.openlabconsulting.com/reset-password?token=XYZ
  expiresInMinutes: number // 15 par défaut
}): Promise<void> {
  const { to, firstName, resetUrl, expiresInMinutes } = params

  const html = `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Réinitialiser votre mot de passe — NexusRH</title>
</head>
<body style="margin:0;padding:0;background:#f4f4f5;font-family:'Segoe UI',Arial,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;padding:40px 0;">
    <tr>
      <td align="center">
        <table width="600" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 4px 24px rgba(0,0,0,0.08);">
          <tr>
            <td style="background:#E85D04;padding:32px 40px;text-align:center;">
              <p style="margin:0;font-size:22px;font-weight:700;color:#fff;">NexusRH</p>
              <p style="margin:4px 0 0;font-size:13px;color:rgba(255,255,255,0.85);">La RH Intelligente d'Abidjan</p>
            </td>
          </tr>
          <tr>
            <td style="padding:40px;">
              <p style="margin:0 0 8px;font-size:13px;color:#6b7280;text-transform:uppercase;letter-spacing:1px;font-weight:600;">RÉINITIALISATION DEMANDÉE</p>
              <h1 style="margin:0 0 16px;font-size:26px;font-weight:700;color:#111827;">
                Bonjour ${firstName} 👋
              </h1>
              <p style="margin:0 0 24px;font-size:16px;color:#374151;line-height:1.6;">
                Nous avons reçu une demande de réinitialisation de votre mot de passe.
                Cliquez sur le bouton ci-dessous pour choisir un nouveau mot de passe.
                <strong>Ce lien est valable ${expiresInMinutes} minutes</strong> et ne peut être utilisé qu'une seule fois.
              </p>

              <div style="text-align:center;margin-bottom:28px;">
                <a href="${resetUrl}" style="display:inline-block;background:#E85D04;color:#fff;text-decoration:none;padding:14px 36px;border-radius:8px;font-size:16px;font-weight:600;letter-spacing:0.3px;">
                  Réinitialiser mon mot de passe →
                </a>
              </div>

              <div style="background:#fff8eb;border-left:4px solid #f59e0b;padding:16px 20px;border-radius:6px;margin-bottom:24px;">
                <p style="margin:0;font-size:13px;color:#78350f;line-height:1.6;">
                  <strong>Vous n'avez pas demandé cette réinitialisation ?</strong><br>
                  Ignorez ce message. Votre mot de passe actuel reste inchangé. Pour toute question, contactez votre administrateur.
                </p>
              </div>

              <p style="margin:0;font-size:12px;color:#9ca3af;line-height:1.5;text-align:center;">
                Si le bouton ne fonctionne pas, copiez ce lien dans votre navigateur :<br>
                <span style="word-break:break-all;color:#6b7280;">${resetUrl}</span>
              </p>
            </td>
          </tr>
          <tr>
            <td style="background:#f9fafb;padding:24px 40px;text-align:center;border-top:1px solid #e5e7eb;">
              <p style="margin:0;font-size:12px;color:#6b7280;line-height:1.5;">
                OpenLab Consulting — Cocody, Rivièra Faya Lauriers 8, Abidjan<br>
                <a href="mailto:waopron@openlabconsulting.com" style="color:#E85D04;text-decoration:none;">waopron@openlabconsulting.com</a>
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`

  await getTransporter().sendMail({
    from: config.smtp.from,
    to,
    subject: `🔑 Réinitialisez votre mot de passe NexusRH`,
    html,
    text: `Bonjour ${firstName},\n\nNous avons reçu une demande de réinitialisation de votre mot de passe NexusRH.\n\nOuvrez ce lien pour choisir un nouveau mot de passe (valable ${expiresInMinutes} minutes, usage unique) :\n${resetUrl}\n\nSi vous n'avez pas demandé cette réinitialisation, ignorez ce message. Votre mot de passe actuel reste inchangé.\n\nOpenLab Consulting — waopron@openlabconsulting.com`,
  })
}

// ABS-016 — email au manager à la soumission d'une demande d'absence (avec lien
// d'approbation). Best-effort : l'appelant le lance sans bloquer la réponse.
export async function sendAbsenceRequestEmail(params: {
  to: string; managerName: string; employeeName: string
  absenceType: string; startDate: string; endDate: string; days: number
  reason?: string | null; tenantName: string; primaryColor?: string | null
  logoUrl?: string | null; approvalUrl: string
  from?: string | null; replyTo?: string | null; smtp?: TenantSmtp | null
}): Promise<void> {
  const { to, managerName, employeeName, absenceType, startDate, endDate, days,
    reason, tenantName, primaryColor, logoUrl, approvalUrl, from, replyTo, smtp } = params
  const color = primaryColor || '#E85D04'
  const html = `<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"></head>
<body style="margin:0;font-family:Arial,sans-serif;background:#f4f4f7;">
  <table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px;">
    <table width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;">
      <tr>${brandHeader(tenantName, 'Demande d\'absence à valider', color, logoUrl)}</tr>
      <tr><td style="padding:32px 40px;color:#1f2937;">
        <p>Bonjour ${managerName},</p>
        <p><strong>${employeeName}</strong> a soumis une demande d'absence soumise à votre validation :</p>
        <table style="width:100%;border-collapse:collapse;margin:16px 0;">
          <tr><td style="padding:6px 0;color:#6b7280;">Type</td><td style="padding:6px 0;text-align:right;font-weight:600;">${absenceType}</td></tr>
          <tr><td style="padding:6px 0;color:#6b7280;">Période</td><td style="padding:6px 0;text-align:right;font-weight:600;">${startDate} → ${endDate} (${days} j)</td></tr>
          ${reason ? `<tr><td style="padding:6px 0;color:#6b7280;">Motif</td><td style="padding:6px 0;text-align:right;">${reason}</td></tr>` : ''}
        </table>
        <p style="text-align:center;margin:24px 0;">
          <a href="${approvalUrl}" style="background:${color};color:#fff;text-decoration:none;padding:12px 28px;border-radius:8px;font-weight:600;display:inline-block;">Examiner la demande</a>
        </p>
        <p style="color:#6b7280;font-size:13px;">Vous recevez cet email en tant que responsable hiérarchique du demandeur.</p>
      </td></tr>
    </table>
  </td></tr></table>
</body></html>`
  await assertTenantSmtpSafe(smtp)
  await transporterFor(smtp).sendMail({
    from: from || smtp?.user || config.smtp.from,
    ...(replyTo ? { replyTo } : {}),
    to,
    subject: `Demande d'absence à valider — ${employeeName}`,
    html,
  })
}

// Circuit de validation de la paie — alerte (niveau en attente) ou relance
// (échéance proche / dépassée) d'un valideur éligible. AUCUNE donnée salariale
// nominative : mois, niveau, échéance et lien vers l'écran de validation.
export async function sendPayrollValidationEmail(params: {
  to: string; firstName?: string | null; tenantName: string; primaryColor?: string | null
  monthLabel: string; level: number; requiredLevels: number
  dueLabel?: string | null; overdue: boolean; kind: 'requested' | 'reminder'; multiSites: boolean
  actionUrl: string
  from?: string | null; replyTo?: string | null; smtp?: TenantSmtp | null
}): Promise<void> {
  const { to, firstName, tenantName, primaryColor, monthLabel, level, requiredLevels,
    dueLabel, overdue, kind, multiSites, actionUrl, from, replyTo, smtp } = params
  const color = primaryColor || '#E85D04'
  const scope = multiSites ? 'multi-filiales ' : ''
  const subject = kind === 'reminder'
    ? (overdue
      ? `Relance : validation de la paie ${scope}${monthLabel} en retard (niveau ${level}/${requiredLevels})`
      : `Relance : paie ${scope}${monthLabel} à valider avant échéance (niveau ${level}/${requiredLevels})`)
    : `Paie ${scope}${monthLabel} à valider (niveau ${level}/${requiredLevels})`
  const intro = kind === 'reminder'
    ? (overdue
      ? `L'échéance de validation de la paie ${scope}<strong>${escapeHtml(monthLabel)}</strong> est dépassée.`
      : `La paie ${scope}<strong>${escapeHtml(monthLabel)}</strong> attend toujours une validation et son échéance approche.`)
    : `La paie ${scope}<strong>${escapeHtml(monthLabel)}</strong> attend une validation.`
  const dueRow = dueLabel
    ? `<tr><td style="padding:6px 0;color:#6b7280;">Échéance</td><td style="padding:6px 0;text-align:right;font-weight:600;${overdue ? 'color:#b91c1c;' : ''}">${escapeHtml(dueLabel)}${overdue ? ' (dépassée)' : ''}</td></tr>`
    : ''
  const html = `<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"></head>
<body style="margin:0;font-family:Arial,sans-serif;background:#f4f4f7;">
  <table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px;">
    <table width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;">
      <tr>${brandHeader(escapeHtml(tenantName), 'Validation de la paie', color, null)}</tr>
      <tr><td style="padding:32px 40px;color:#1f2937;">
        <p>Bonjour ${escapeHtml(firstName || '')},</p>
        <p>${intro}</p>
        <table style="width:100%;border-collapse:collapse;margin:16px 0;">
          <tr><td style="padding:6px 0;color:#6b7280;">Mois</td><td style="padding:6px 0;text-align:right;font-weight:600;">${escapeHtml(monthLabel)}</td></tr>
          <tr><td style="padding:6px 0;color:#6b7280;">Niveau en attente</td><td style="padding:6px 0;text-align:right;font-weight:600;">${level}/${requiredLevels}</td></tr>
          ${dueRow}
        </table>
        <p style="text-align:center;margin:24px 0;">
          <a href="${escapeHtml(actionUrl)}" style="background:${color};color:#fff;text-decoration:none;padding:12px 28px;border-radius:8px;font-weight:600;display:inline-block;">Examiner la paie</a>
        </p>
        <p style="color:#6b7280;font-size:13px;">Vous recevez cet email car vous pouvez valider ce niveau du circuit de paie (séparation des tâches : l'initiateur et les approbateurs des niveaux précédents ne sont pas sollicités).</p>
      </td></tr>
    </table>
  </td></tr></table>
</body></html>`
  const text = `Bonjour ${firstName || ''},\n\n${intro.replace(/<[^>]+>/g, '')}\n\nMois : ${monthLabel}\nNiveau en attente : ${level}/${requiredLevels}\n`
    + (dueLabel ? `Échéance : ${dueLabel}${overdue ? ' (dépassée)' : ''}\n` : '')
    + `\nExaminer la paie : ${actionUrl}\n`
  await assertTenantSmtpSafe(smtp)
  await transporterFor(smtp).sendMail({
    from: from || smtp?.user || config.smtp.from,
    ...(replyTo ? { replyTo } : {}),
    to,
    subject,
    html,
    text,
  })
}

// Email de TEST de la configuration d'envoi (Paramètres → Email). Permet à
// l'admin de vérifier immédiatement ses identifiants SMTP : l'envoi passe par
// le serveur du tenant si `smtp` est fourni, sinon par la plateforme (repli).
export async function sendTestEmail(params: {
  to: string; tenantName: string; primaryColor?: string | null
  from?: string | null; replyTo?: string | null; smtp?: TenantSmtp | null
}): Promise<void> {
  const { to, tenantName, primaryColor, from, replyTo, smtp } = params
  const color = primaryColor || '#E85D04'
  const via = smtp?.host
    ? `votre serveur SMTP (<strong>${smtp.host}</strong>)`
    : 'le serveur de la plateforme NexusRH (aucun serveur SMTP tenant configuré)'
  const html = `<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"></head>
<body style="margin:0;font-family:Arial,sans-serif;background:#f4f4f7;">
  <table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px;">
    <table width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;">
      <tr>${brandHeader(tenantName, 'Test de la configuration email', color, null)}</tr>
      <tr><td style="padding:32px 40px;color:#1f2937;">
        <p>✅ <strong>Ceci est un email de test</strong> envoyé depuis les paramètres de <strong>${tenantName}</strong> sur NexusRH.</p>
        <p>Il a été acheminé via ${via}.</p>
        <p style="color:#6b7280;font-size:13px;">Si vous recevez ce message, votre configuration d'envoi fonctionne. Aucune action n'est requise.</p>
      </td></tr>
    </table>
  </td></tr></table>
</body></html>`
  await assertTenantSmtpSafe(smtp)
  await transporterFor(smtp).sendMail({
    from: from || smtp?.user || config.smtp.from,
    ...(replyTo ? { replyTo } : {}),
    to,
    subject: `✅ Email de test — ${tenantName} (NexusRH)`,
    html,
    text: `Ceci est un email de test envoyé depuis les paramètres de ${tenantName} sur NexusRH. Si vous recevez ce message, votre configuration d'envoi fonctionne.`,
  })
}

// Virement bancaire — envoie le fichier .xlsx d'ordre de virement à la banque.
export async function sendBankTransferEmail(params: {
  to: string; bankName: string; month: string; count: number; total: number
  tenantName: string; primaryColor?: string | null
  attachment: { filename: string; content: Buffer }
  from?: string | null; replyTo?: string | null; smtp?: TenantSmtp | null
}): Promise<void> {
  const { to, bankName, month, count, total, tenantName, primaryColor, attachment, from, replyTo, smtp } = params
  const color = primaryColor || '#E85D04'
  const totalFmt = total.toLocaleString('fr-FR')
  const html = `<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"></head>
<body style="margin:0;font-family:Arial,sans-serif;background:#f4f4f7;">
  <table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px;">
    <table width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;">
      <tr>${brandHeader(tenantName, 'Ordre de virement des salaires', color, null)}</tr>
      <tr><td style="padding:32px 40px;color:#1f2937;">
        <p>Bonjour,</p>
        <p>Veuillez trouver ci-joint l'ordre de virement des salaires de <strong>${tenantName}</strong> pour la période <strong>${month}</strong>, à exécuter sur les comptes des bénéficiaires (banque <strong>${bankName}</strong>).</p>
        <table style="width:100%;border-collapse:collapse;margin:16px 0;">
          <tr><td style="padding:6px 0;color:#6b7280;">Nombre de virements</td><td style="padding:6px 0;text-align:right;font-weight:600;">${count}</td></tr>
          <tr><td style="padding:6px 0;color:#6b7280;">Montant total</td><td style="padding:6px 0;text-align:right;font-weight:700;">${totalFmt} FCFA</td></tr>
        </table>
        <p style="color:#6b7280;font-size:13px;">Le détail (bénéficiaire, IBAN/RIB, montant) figure dans le fichier Excel joint.</p>
      </td></tr>
    </table>
  </td></tr></table>
</body></html>`
  await assertTenantSmtpSafe(smtp)
  await transporterFor(smtp).sendMail({
    from: from || smtp?.user || config.smtp.from,
    ...(replyTo ? { replyTo } : {}),
    to,
    subject: `Ordre de virement des salaires — ${tenantName} — ${month}`,
    html,
    attachments: [{ filename: attachment.filename, content: attachment.content }],
  })
}

// Contrat de travail signé déposé dans l'espace employé. AUCUNE pièce jointe ni
// donnée contractuelle dans l'email (salaire, clauses) : seulement un lien vers
// /mon-espace, où le document n'est servi qu'après authentification.
export async function sendSignedContractAvailableEmail(params: {
  to: string; firstName?: string | null; tenantName: string; primaryColor?: string | null
  actionUrl: string
  from?: string | null; replyTo?: string | null; smtp?: TenantSmtp | null
}): Promise<void> {
  const { to, firstName, tenantName, primaryColor, actionUrl, from, replyTo, smtp } = params
  const color = primaryColor || '#E85D04'
  const html = `<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"></head>
<body style="margin:0;font-family:Arial,sans-serif;background:#f4f4f7;">
  <table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px;">
    <table width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;">
      <tr>${brandHeader(escapeHtml(tenantName), 'Votre contrat de travail', color, null)}</tr>
      <tr><td style="padding:32px 40px;color:#1f2937;">
        <p>Bonjour ${escapeHtml(firstName || '')},</p>
        <p>Votre contrat de travail signé a été déposé dans votre espace personnel par <strong>${escapeHtml(tenantName)}</strong>. Vous pouvez le consulter et le télécharger à tout moment.</p>
        <p style="text-align:center;margin:24px 0;">
          <a href="${escapeHtml(actionUrl)}" style="background:${color};color:#fff;text-decoration:none;padding:12px 28px;border-radius:8px;font-weight:600;display:inline-block;">Consulter mon contrat</a>
        </p>
        <p style="color:#6b7280;font-size:13px;">Pour des raisons de confidentialité, le document n'est pas joint à cet email : il n'est accessible qu'après connexion à votre espace.</p>
      </td></tr>
    </table>
  </td></tr></table>
</body></html>`
  await assertTenantSmtpSafe(smtp)
  await transporterFor(smtp).sendMail({
    from: from || smtp?.user || config.smtp.from,
    ...(replyTo ? { replyTo } : {}),
    to,
    subject: `Votre contrat de travail signé est disponible — ${tenantName}`,
    html,
    text: `Bonjour ${firstName || ''},\n\nVotre contrat de travail signé a été déposé dans votre espace personnel par ${tenantName}.\n\nConsulter mon contrat : ${actionUrl}\n\nPour des raisons de confidentialité, le document n'est pas joint à cet email.`,
  })
}

/**
 * Échappe une valeur avant insertion dans le HTML d'un courriel. Le contenu
 * vient d'un formulaire PUBLIC : sans cela, un `<script>` ou une balise
 * `<img onerror>` se retrouverait tel quel dans la boîte du destinataire.
 */
export function escapeHtml(v: string | null | undefined): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

const DEMO_PLAN_LABELS: Record<string, string> = {
  starter: 'Starter', business: 'Business', enterprise: 'Enterprise', public_sector: 'Secteur public',
}

/**
 * Demande de démonstration venue de la page publique. Expéditeur = plateforme,
 * `replyTo` = le prospect, pour répondre d'un clic. Le nom de l'expéditeur
 * affiché n'est PAS le nom saisi : un nom hostile ne doit pas pouvoir se
 * déguiser en en-tête.
 */
export async function sendDemoRequestEmail(params: {
  to: string; fullName: string; company: string; email: string
  phone?: string | null; headcount?: string | null; message?: string | null
  plan?: string | null
}): Promise<void> {
  const { to, fullName, company, email, phone, headcount, message, plan } = params
  const planLabel = plan ? (DEMO_PLAN_LABELS[plan] ?? plan) : null
  const row = (label: string, value: string | null | undefined): string =>
    value ? `<tr><td style="padding:6px 0;color:#6b7280;">${escapeHtml(label)}</td><td style="padding:6px 0;font-weight:600;">${escapeHtml(value)}</td></tr>` : ''
  const html = `<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"></head>
<body style="margin:0;font-family:Arial,sans-serif;background:#f4f4f7;">
  <table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px;">
    <table width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;">
      <tr><td style="background:#0B3B2E;color:#fff;padding:20px 40px;font-size:18px;font-weight:700;">Nouvelle demande de démonstration</td></tr>
      <tr><td style="padding:28px 40px;color:#1f2937;">
        <table style="width:100%;border-collapse:collapse;">
          ${row('Société', company)}
          ${row('Contact', fullName)}
          ${row('Email', email)}
          ${row('Téléphone', phone)}
          ${row('Effectif', headcount)}
          ${row('Offre', planLabel)}
        </table>
        ${message ? `<p style="margin-top:18px;color:#6b7280;">Message</p><p style="white-space:pre-wrap;border-left:3px solid #E85D04;padding-left:12px;">${escapeHtml(message)}</p>` : ''}
        <p style="margin-top:22px;color:#6b7280;font-size:13px;">Répondez directement à ce courriel : il est adressé au prospect.</p>
      </td></tr>
    </table>
  </td></tr></table>
</body></html>`
  const text = [
    'Nouvelle demande de démonstration',
    `Société : ${company}`, `Contact : ${fullName}`, `Email : ${email}`,
    phone ? `Téléphone : ${phone}` : '', headcount ? `Effectif : ${headcount}` : '',
    planLabel ? `Offre : ${planLabel}` : '',
    message ? `
Message :
${message}` : '',
  ].filter(Boolean).join(String.fromCharCode(10))

  await transporterFor(null).sendMail({
    from: config.smtp.from,
    to,
    replyTo: email,
    subject: `Demande de démo — ${company}`,
    html,
    text,
  })
}

/** Retire tout caractère de contrôle d'une valeur reprise dans un en-tête (sujet). */
function headerText(v: string): string {
  return [...v].filter(ch => ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) !== 0x7F).join('').slice(0, 160)
}

/**
 * Inscription en ligne — lien de vérification de l'adresse (usage unique,
 * expirant). Aucun mot de passe dans ce courriel : il est choisi sur la page
 * ouverte par le lien. Le jeton est dans le FRAGMENT de l'URL (#token=…).
 */
export async function sendSignupVerificationEmail(params: {
  to: string; firstName: string; company: string; verifyUrl: string
  expiresInHours: number; lang: 'fr' | 'en'
}): Promise<void> {
  const { to, firstName, company, verifyUrl, expiresInHours, lang } = params
  const en = lang === 'en'
  const title = en ? 'Confirm your email to start your 30-day trial' : 'Confirmez votre adresse pour démarrer votre essai de 30 jours'
  const intro = en
    ? `Hello ${escapeHtml(firstName)}, you asked to create a NexusRH trial space for <strong>${escapeHtml(company)}</strong>.`
    : `Bonjour ${escapeHtml(firstName)}, vous avez demandé la création d'un espace d'essai NexusRH pour <strong>${escapeHtml(company)}</strong>.`
  const cta = en ? 'Confirm and choose my password' : 'Confirmer et choisir mon mot de passe'
  const validity = en
    ? `This link is valid for ${expiresInHours} hours and can be used only once.`
    : `Ce lien est valable ${expiresInHours} heures et ne peut servir qu'une fois.`
  const ignore = en
    ? 'Did not request this? Ignore this message: nothing will be created.'
    : "Vous n'êtes pas à l'origine de cette demande ? Ignorez ce message : rien ne sera créé."
  const html = `<!DOCTYPE html><html lang="${en ? 'en' : 'fr'}"><head><meta charset="UTF-8"></head>
<body style="margin:0;font-family:Arial,sans-serif;background:#f4f4f7;">
  <table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px;">
    <table width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;">
      <tr><td style="background:#E85D04;color:#fff;padding:20px 40px;font-size:18px;font-weight:700;">NexusRH</td></tr>
      <tr><td style="padding:28px 40px;color:#1f2937;line-height:1.6;">
        <h1 style="font-size:20px;margin:0 0 12px;">${escapeHtml(title)}</h1>
        <p>${intro}</p>
        <p style="text-align:center;margin:28px 0;">
          <a href="${escapeHtml(verifyUrl)}" style="display:inline-block;background:#E85D04;color:#fff;text-decoration:none;padding:14px 30px;border-radius:8px;font-weight:600;">${escapeHtml(cta)}</a>
        </p>
        <p style="color:#6b7280;font-size:13px;">${escapeHtml(validity)}<br>${escapeHtml(ignore)}</p>
        <p style="color:#9ca3af;font-size:12px;word-break:break-all;">${escapeHtml(verifyUrl)}</p>
      </td></tr>
      <tr><td style="background:#f9fafb;padding:18px 40px;font-size:12px;color:#6b7280;">OpenLab Consulting — Abidjan · waopron@openlabconsulting.com</td></tr>
    </table>
  </td></tr></table>
</body></html>`
  const text = [title, '', en ? `Company: ${company}` : `Entreprise : ${company}`, '', verifyUrl, '', validity, ignore]
    .join(String.fromCharCode(10))
  await transporterFor(null).sendMail({
    from: config.smtp.from,
    to,
    subject: en ? 'NexusRH — confirm your email' : 'NexusRH — confirmez votre adresse',
    html,
    text,
  })
}

/** Inscription confirmée et espace d'essai créé — avis à l'équipe commerciale. */
export async function sendSignupNotificationEmail(params: {
  to: string; company: string; fullName: string; email: string; phone?: string | null
  country: string; city: string; headcount: string; plan?: string | null
  partnerCode?: string | null; partnerLabel?: string | null; tenantSlug: string; trialEndsAt: string
}): Promise<void> {
  const p = params
  const planLabel = p.plan ? (DEMO_PLAN_LABELS[p.plan] ?? p.plan) : null
  const partner = p.partnerCode
    ? `${p.partnerCode}${p.partnerLabel ? ` (${p.partnerLabel})` : ' (code non reconnu)'}`
    : null
  const row = (label: string, value: string | null | undefined): string =>
    value ? `<tr><td style="padding:6px 0;color:#6b7280;">${escapeHtml(label)}</td><td style="padding:6px 0;font-weight:600;">${escapeHtml(value)}</td></tr>` : ''
  const html = `<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"></head>
<body style="margin:0;font-family:Arial,sans-serif;background:#f4f4f7;">
  <table width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px;">
    <table width="560" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:12px;overflow:hidden;">
      <tr><td style="background:#0B3B2E;color:#fff;padding:20px 40px;font-size:18px;font-weight:700;">Nouvel essai de 30 jours</td></tr>
      <tr><td style="padding:28px 40px;color:#1f2937;">
        <table style="width:100%;border-collapse:collapse;">
          ${row('Société', p.company)}
          ${row('Contact', p.fullName)}
          ${row('Email', p.email)}
          ${row('Téléphone', p.phone)}
          ${row('Pays', p.country)}
          ${row('Ville', p.city)}
          ${row('Effectif estimé', p.headcount)}
          ${row('Offre envisagée', planLabel)}
          ${row('Code partenaire', partner)}
          ${row('Espace', p.tenantSlug)}
          ${row('Fin d\'essai', p.trialEndsAt)}
        </table>
        <p style="margin-top:22px;color:#6b7280;font-size:13px;">Suivi : Plateforme → Demandes et inscriptions. Répondez à ce courriel pour écrire au prospect.</p>
      </td></tr>
    </table>
  </td></tr></table>
</body></html>`
  const text = [
    'Nouvel essai de 30 jours',
    `Société : ${p.company}`, `Contact : ${p.fullName}`, `Email : ${p.email}`,
    p.phone ? `Téléphone : ${p.phone}` : '', `Pays : ${p.country}`, `Ville : ${p.city}`,
    `Effectif estimé : ${p.headcount}`, planLabel ? `Offre envisagée : ${planLabel}` : '',
    partner ? `Code partenaire : ${partner}` : '', `Espace : ${p.tenantSlug}`, `Fin d'essai : ${p.trialEndsAt}`,
  ].filter(Boolean).join(String.fromCharCode(10))
  await transporterFor(null).sendMail({
    from: config.smtp.from,
    to: p.to,
    replyTo: p.email,
    subject: `Nouvel essai — ${headerText(p.company)}`,
    html,
    text,
  })
}
