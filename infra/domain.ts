/**
 * The site's own domain (docs/RUNBOOK.md, "A domain of your own"): what may be given, and what a deploy checks before
 * it touches anything. CloudFront and Cognito would refuse the same things, but only in the middle of the deploy, which
 * CloudFormation then rolls back.
 */

/** Without a `domain`, the site is at its CloudFront address. With one, it answers at both. */
export interface Domain {
  /** The site's address, e.g. "www.example.com": the one in links, link previews and the sitemap. */
  domain?: string
  /** Its other names, e.g. "example.com". The site works there too. */
  domainAliases: string[]
  /** An ACM certificate in us-east-1 for all of them. */
  certificateArn?: string
}

/** As CloudFront takes it: lowercase, without https://, a path or a dot at the end. */
const HOST_NAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/
const CERTIFICATE_ARN = /^arn:aws:acm:us-east-1:\d{12}:certificate\/[\w-]+$/

/** From what the deploy was given (`aliases`: a comma-separated list). Throws on anything that can't work. */
export function parseDomain(domain?: string, aliases?: string, certificateArn?: string): Domain {
  const names = (aliases ?? '').split(',').map((name) => name.trim())
  const domainAliases = [...new Set(names)].filter((name) => name && name !== domain)
  const invalid = [domain ?? '', ...domainAliases].filter((name) => name && !HOST_NAME.test(name))
  if (invalid.length) throw new Error(`Not a domain name (like www.example.com): ${invalid.join(', ')}`)
  if (domainAliases.length && !domain) throw new Error('--domain-aliases needs --domain: the address the site goes by')
  if (Boolean(domain) !== Boolean(certificateArn)) {
    throw new Error('--domain and --certificate-arn go together: CloudFront takes no domain without its certificate')
  }
  if (certificateArn && !CERTIFICATE_ARN.test(certificateArn)) {
    throw new Error(`Not an ACM certificate in us-east-1: ${certificateArn}`)
  }
  return { domain, domainAliases, certificateArn }
}

/** What `aws acm describe-certificate` says about a certificate (the parts that matter here). */
export interface Certificate {
  Status?: string
  SubjectAlternativeNames?: string[]
}

/** A wildcard covers one level: *.example.com is for www.example.com, not for example.com or a.b.example.com. */
const covers = (pattern: string, name: string) =>
  pattern === name || (pattern.startsWith('*.') && pattern.slice(1) === name.slice(name.indexOf('.')))

/** Why CloudFront wouldn't take this certificate for these names. Null: it would. */
export function certificateProblem(certificate: Certificate, names: string[]): string | null {
  const patterns = certificate.SubjectAlternativeNames ?? []
  const missing = names.filter((name) => !patterns.some((pattern) => covers(pattern, name)))
  if (missing.length) return `not for ${missing.join(', ')}`
  return certificate.Status === 'ISSUED' ? null : `not issued (${certificate.Status ?? 'no status'})`
}

/** The domain the deployed site has, by the app stack's outputs. Undefined: it is at its CloudFront address. */
export function deployedDomain(outputs: Record<string, string>): string | undefined {
  const { SiteUrl, DistributionDomain } = outputs
  return SiteUrl && SiteUrl !== `https://${DistributionDomain}` ? new URL(SiteUrl).hostname : undefined
}
