/** The site's own domain: what a deploy may be given, and what it checks before it touches anything. */
import { describe, expect, it } from 'vitest'
import { certificateProblem, deployedDomain, parseDomain } from '../domain'

const ARN = 'arn:aws:acm:us-east-1:123456789012:certificate/0a1b2c3d-4e5f-6789-abcd-ef0123456789'

describe('what a deploy is given', () => {
  it('is the address, its other names, and the certificate for all of them', () => {
    expect(parseDomain('www.example.com', 'example.com', ARN)).toEqual({
      domain: 'www.example.com',
      domainAliases: ['example.com'],
      certificateArn: ARN,
    })
    expect(parseDomain('www.example.com', undefined, ARN).domainAliases).toEqual([])
    // CloudFront refuses a name that is there twice.
    const several = parseDomain('www.example.com', 'example.com, www.example.com,example.org,example.com', ARN)
    expect(several.domainAliases).toEqual(['example.com', 'example.org'])
    expect(parseDomain('xn--bcher-kva.example', 'a-1.b.example.co.in', ARN).domain).toBe('xn--bcher-kva.example')
  })

  it('may be nothing: the site is at its CloudFront address', () => {
    const none = { domain: undefined, domainAliases: [], certificateArn: undefined }
    expect(parseDomain()).toEqual(none)
    expect(parseDomain(undefined, '', undefined)).toEqual(none)
  })

  it('is refused when it is not a name', () => {
    for (const name of [
      'https://www.example.com',
      'www.example.com/',
      'www.example.com.',
      'www.example.com:443',
      'WWW.example.com',
      '*.example.com', // CloudFront takes it, but nobody could sign in: Cognito's return addresses have no wildcards.
      'example',
      '-www.example.com',
      'www..example.com',
      'www.example.com example.com',
      '--certificate-arn', // a flag without its value
    ]) {
      expect(() => parseDomain(name, undefined, ARN), name).toThrow(/Not a domain name/)
      expect(() => parseDomain('www.example.com', name, ARN), name).toThrow(/Not a domain name/)
    }
  })

  it('is refused without its certificate, or with another kind of one', () => {
    expect(() => parseDomain('www.example.com')).toThrow(/go together/)
    expect(() => parseDomain(undefined, undefined, ARN)).toThrow(/go together/)
    expect(() => parseDomain(undefined, 'example.com', ARN)).toThrow(/needs --domain/)
    for (const arn of [
      ARN.replace('us-east-1', 'ap-south-1'),
      ARN.replace(':acm:', ':iam:'),
      ARN.slice(0, -37),
      '--yes',
    ]) {
      expect(() => parseDomain('www.example.com', undefined, arn), arn).toThrow(/Not an ACM certificate in us-east-1/)
    }
  })
})

describe('the certificate', () => {
  const names = ['www.example.com', 'example.com']
  const issued = { Status: 'ISSUED', SubjectAlternativeNames: names }

  it('is good when it is issued for every name', () => {
    expect(certificateProblem(issued, names)).toBeNull()
    expect(certificateProblem(issued, ['www.example.com'])).toBeNull()
  })

  it('is not before it is issued, or once it is not valid any more', () => {
    for (const Status of ['PENDING_VALIDATION', 'VALIDATION_TIMED_OUT', 'FAILED', 'EXPIRED', 'REVOKED']) {
      expect(certificateProblem({ ...issued, Status }, names)).toBe(`not issued (${Status})`)
    }
    expect(certificateProblem({ SubjectAlternativeNames: names }, names)).toMatch(/not issued/)
  })

  it('is not when a name is missing', () => {
    expect(certificateProblem(issued, [...names, 'example.org'])).toBe('not for example.org')
    expect(certificateProblem({ Status: 'ISSUED' }, names)).toBe('not for www.example.com, example.com')
  })

  it('covers one level with a wildcard', () => {
    const wildcard = { Status: 'ISSUED', SubjectAlternativeNames: ['*.example.com'] }
    expect(certificateProblem(wildcard, ['www.example.com', 'auth.example.com'])).toBeNull()
    for (const name of ['example.com', 'a.b.example.com', 'www.example.org', 'wwwexample.com']) {
      expect(certificateProblem(wildcard, [name])).toBe(`not for ${name}`)
    }
  })
})

describe('the domain the live site has', () => {
  const DistributionDomain = 'd111111abcdef8.cloudfront.net'

  it('is the address in the outputs, when that is not the CloudFront one', () => {
    expect(deployedDomain({ SiteUrl: 'https://www.example.com', DistributionDomain })).toBe('www.example.com')
    expect(deployedDomain({ SiteUrl: `https://${DistributionDomain}`, DistributionDomain })).toBeUndefined()
  })

  it('is none before the first deploy', () => {
    expect(deployedDomain({})).toBeUndefined()
  })
})
