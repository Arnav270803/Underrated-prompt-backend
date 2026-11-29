/**
 * The CloudFront Function on every page request (not /api/*):
 *   - app pages (/p/…, /u/…, /skills/…: handles can contain dots, so these never count as files) get /index.html,
 *     except that link-preview bots asking for /p/<slug>-<id> or /skills/<slug>-<id> get /og/<id>.html, a small page
 *     with that prompt's or skill's title, description and image;
 *   - files (/data, /img, /og, /assets, or a known file extension) are served as they are;
 *   - everything else gets /index.html and the app's own router takes over.
 *
 * Written for the CloudFront Functions runtime (cloudfront-js-2.0): plain functions and regular expressions.
 */
export const ROUTER_SOURCE = `
var APP = /^\\/(p|u|skills)\\//;
var ITEM = /^\\/(?:p|skills)\\/(?:[^\\/]*-)?([A-Za-z0-9]{10})\\/?$/;
var PASS = /^\\/(data|img|og|assets)\\//;
var FILE = /\\.(html|json|js|mjs|css|map|webp|png|jpe?g|gif|svg|avif|ico|txt|xml|webmanifest|woff2?)$/i;
var PREVIEW_BOTS = /facebookexternalhit|facebot|twitterbot|discordbot|slackbot|slack-imgproxy|whatsapp|linkedinbot|telegrambot|redditbot|pinterestbot|skypeuripreview|embedly|iframely|vkshare|mastodon|bluesky|applebot|google-inspectiontool|snapchat|viber|line\\//i;

function handler(event) {
  var request = event.request;
  var uri = request.uri;
  if (APP.test(uri)) {
    var match = ITEM.exec(uri);
    var agent = request.headers['user-agent'];
    if (match && agent && PREVIEW_BOTS.test(agent.value)) {
      request.uri = '/og/' + match[1] + '.html';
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
