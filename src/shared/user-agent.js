'use strict';

const { buildWindowsChromeUa } = require('../../fp-sdk/lib/fp-generator');

function effectiveUserAgent({ fp, customUa } = {}, browserVersion) {
  if (customUa) return customUa;
  if (!fp) return '';
  if (browserVersion && fp.ua?.fullVersion && fp.uaString) {
    const reduced = buildWindowsChromeUa(fp.ua.fullVersion);
    const full = buildWindowsChromeUa(fp.ua.fullVersion, false);
    if (fp.uaString === reduced || fp.uaString === full) {
      return buildWindowsChromeUa(browserVersion, fp.uaString === reduced || !fp.uaFormat);
    }
  }
  if (!fp.uaFormat && fp.ua?.fullVersion && fp.uaString === buildWindowsChromeUa(fp.ua.fullVersion, false)) {
    return buildWindowsChromeUa(fp.ua.fullVersion);
  }
  return fp.uaString;
}

module.exports = { effectiveUserAgent };
