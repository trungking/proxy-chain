/**
 * Bypass list utilities for URL pattern matching and formatting
 */

// Update the formatBypassEntry function to better handle domains
export function formatBypassEntry(entry) {
  entry = entry.trim().toLowerCase();
  if (!entry) return null;

  try {
    // If it's already a pattern like *.example.com or <local> or an IP, keep it
    if (entry === '<local>' || /^\d{1,3}(\.\d{1,3}){3}(?:\/\d{1,2})?$/.test(entry)) {
      return entry;
    }
    
    // Add a scheme if missing, for URL constructor to work reliably
    let urlToParse = entry;
    if (!urlToParse.includes('://')) {
      urlToParse = 'http://' + urlToParse; 
    }
    const url = new URL(urlToParse);
    let hostname = url.hostname;
    
    // Always remove www. prefix if present
    hostname = hostname.replace(/^www\./, '');
    
    // If it's not already a wildcard pattern, make it one
    if (!hostname.startsWith('*.')) {
      hostname = '*.' + hostname;
    }
    
    return hostname;
  } catch (e) {
    // If parsing fails, try to handle it as a simple hostname
    entry = entry.replace(/^www\./, ''); // Remove www. if present
    if (entry.includes('/') || entry.includes(':') || entry.includes('?')){
      console.warn(`Bypass entry "${entry}" could not be parsed as URL and seems complex, not auto-formatting.`);
      return entry;
    }
    // Add wildcard for subdomains if not present
    if (!entry.startsWith('*.')) {
      entry = '*.' + entry;
    }
    return entry;
  }
}

function parseIpv4ToUint32(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const num = Number(part);
    if (num < 0 || num > 255) return null;
    value = ((value << 8) | num) >>> 0;
  }
  return value;
}

function matchesIpOrCidr(hostname, pattern) {
  const ipNum = parseIpv4ToUint32(hostname);
  if (ipNum === null) return false;

  if (!pattern.includes('/')) {
    const patternNum = parseIpv4ToUint32(pattern);
    return patternNum !== null && ipNum === patternNum;
  }

  const [networkIp, prefixStr] = pattern.split('/');
  const networkNum = parseIpv4ToUint32(networkIp);
  const prefix = Number(prefixStr);
  if (networkNum === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    return false;
  }
  if (prefix === 0) return true;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return ((ipNum & mask) >>> 0) === ((networkNum & mask) >>> 0);
}

// Update the isUrlInBypassList function to better handle paths, CIDR, and subdomains
export function isUrlInBypassList(url, bypassList) {
  if (!url || !bypassList) return false;
  
  try {
    const urlObj = new URL(url);
    if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') {
      return false;
    }
    let hostname = urlObj.hostname.toLowerCase();
    
    // Remove www. from the hostname for comparison
    hostname = hostname.replace(/^www\./, '');
    
    // Debug log to trace bypass checks
    console.log(`Checking if ${hostname} is in bypass list...`);
    
    for (const rawPattern of bypassList) {
      if (!rawPattern || typeof rawPattern !== 'string') continue;
      const pattern = rawPattern.trim().toLowerCase();
      if (!pattern) continue;

      // For <local> patterns
      if (pattern === '<local>') {
        if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname.includes('.local') || !hostname.includes('.')) {
          console.log(`✓ ${hostname} matches <local> pattern`);
          return true;
        }
        continue;
      }
      
      // For IPv4 addresses and CIDR ranges
      if (/^\d{1,3}(\.\d{1,3}){3}(?:\/\d{1,2})?$/.test(pattern)) {
        if (matchesIpOrCidr(hostname, pattern)) {
          console.log(`✓ ${hostname} matches IP/CIDR pattern ${pattern}`);
          return true;
        }
        continue;
      }
      
      // For domain patterns - strip any wildcards for comparison
      const domainPattern = pattern.replace(/^\*\./, '').replace(/^\./, '').replace(/^www\./, '');
      if (!domainPattern) continue;
      
      // Check for exact match
      if (hostname === domainPattern) {
        console.log(`✓ ${hostname} exact match with ${pattern}`);
        return true;
      }
      
      // Check if hostname is a subdomain of pattern (e.g., assets.twitch.tv matches twitch.tv)
      if (hostname.endsWith('.' + domainPattern)) {
        console.log(`✓ ${hostname} is subdomain of ${pattern}`);
        return true;
      }
    }
    
    console.log(`✗ ${hostname} NOT found in bypass list`);
    return false;
  } catch (e) {
    console.error('Error checking URL against bypass list:', e);
    return false;
  }
}

export function formatBypassListForChrome(userBypassList) {
  // Format the bypass list patterns for Chrome's proxy API.
  // In Chromium's ProxyBypassRules, "*.example.com" only matches subdomains and NOT "example.com",
  // so for domain rules we emit both the root domain and wildcard subdomain.
  const formatted = [];

  for (const rawPattern of userBypassList) {
    if (!rawPattern || typeof rawPattern !== 'string') continue;
    let pattern = rawPattern.trim().toLowerCase();
    if (!pattern) continue;

    // Keep <local> and localhost as-is
    if (pattern === '<local>' || pattern === 'localhost') {
      formatted.push(pattern);
      continue;
    }

    // For IP addresses with optional CIDR notation, keep as-is
    if (/^\d{1,3}(\.\d{1,3}){3}(?:\/\d{1,2})?$/.test(pattern)) {
      formatted.push(pattern);
      continue;
    }

    // Strip leading wildcard/dot/www so both root domain and subdomains match
    const baseDomain = pattern.replace(/^\*\./, '').replace(/^\./, '').replace(/^www\./, '');
    if (!baseDomain) continue;

    formatted.push(baseDomain);
    formatted.push(`*.${baseDomain}`);
  }

  return [...new Set(formatted)];
} 