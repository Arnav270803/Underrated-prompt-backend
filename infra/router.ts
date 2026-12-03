/**
 * The CloudFront Functions on every page request (not /api/*).
 *
 * Viewer request (ROUTER_SOURCE):
 *   - a prompt's or a skill's page (/p/<slug>-<id>, /skills/<slug>-<id>) gets /page/<id>.html, for everyone (people, search
 *     engines, link-preview bots): that item's own title, description, canonical link, preview tags and text, which then
 *     loads the app (src/publisher/pages.ts);
 *   - with `?app=1` it gets /index.html instead: where people are sent when there is no such page (below);
 *   - other app pages (/p/…, /u/…, /skills/…: handles can contain dots, so these never count as files) get /index.html;
 *   - files (/data, /img, /og, /page, /assets, or a known file extension) are served as they are;
 *   - everything else gets /index.html and the app's own router takes over.
 *
 * Viewer response (ROUTER_RESPONSE_SOURCE): when an item has no page (not approved yet, removed, a wrong ID), people are
 * sent on to the same address with `?app=1`, so the app says so (or, for its owner or the admin, shows it) as before.
 * Bots get the 404 as it is, so search engines drop removed items.
 *
 * Written for the CloudFront Functions runtime (cloudfront-js-2.0): plain functions and regular expressions.
 */
export const ROUTER_SOURCE = `
var APP = /^\\/(p|u|skills)\\//;
var ITEM = /^\\/(?:p|skills)\\/(?:[^\\/]*-)?([A-Za-z0-9]{10})\\/?$/;
var PASS = /^\\/(data|img|og|page|assets)\\//;
var FILE = /\\.(html|json|js|mjs|css|map|webp|png|jpe?g|gif|svg|avif|ico|txt|xml|webmanifest|woff2?)$/i;

function handler(event) {
  var request = event.request;
  var uri = request.uri;
  if (APP.test(uri)) {
    var match = ITEM.exec(uri);
    var app = request.querystring && request.querystring.app;
    if (match && !app) {
      request.headers['x-item-page'] = { value: uri };
      request.uri = '/page/' + match[1] + '.html';
      return request;
    }
    request.uri = '/index.html';
    return request;
  }
  if (PASS.test(uri) || FILE.test(uri)) return request;
  request.uri = '/index.html';
  return request;
}
`

export const ROUTER_RESPONSE_SOURCE = `
var ITEM = /^\\/(?:p|skills)\\/(?:[^\\/]*-)?[A-Za-z0-9]{10}\\/?$/;
var BOTS = /bot|crawl|spider|slurp|facebookexternalhit|embedly|iframely|whatsapp|vkshare|mastodon|bluesky|snapchat|viber|line\\/|google-inspectiontool|lighthouse|curl|wget|python|node-fetch|go-http/i;

function handler(event) {
  var response = event.response;
  var status = response.statusCode;
  if (status !== 403 && status !== 404) return response;
  var request = event.request;
  var page = request.headers['x-item-page'];
  var uri = page ? page.value : request.uri;
  if (!ITEM.test(uri)) return response;
  var agent = request.headers['user-agent'];
  if (!agent || BOTS.test(agent.value)) return response;
  return {
    statusCode: 302,
    statusDescription: 'Found',
    headers: {
      location: { value: uri + '?app=1' },
      'cache-control': { value: 'no-store' },
    },
  };
}
`
