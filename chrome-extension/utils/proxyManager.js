/**
 * Chrome Proxy Settings Management
 */

import { getStoredBypassList, getProxyStatus } from './storage.js';
import { formatBypassListForChrome } from './bypassList.js';

// Legacy default used only as a display fallback for older installs.
export const DEFAULT_LOCAL_PROXY_ADDRESS = '127.0.0.1:9999';

export async function setChromeProxy(proxyUrl) {
  if (!proxyUrl) {
    throw new Error('Local proxy address is required.');
  }

  const userBypassList = await getStoredBypassList();
  console.log('Using bypass list:', userBypassList);

  // Parse the proxy URL
  const [host, portStr] = proxyUrl.split(':');
  const port = parseInt(portStr, 10);

  if (!host || isNaN(port)) {
    console.error(`Invalid proxy URL format: ${proxyUrl}`);
    throw new Error(`Invalid proxy URL format: ${proxyUrl}`);
  }

  const formattedBypassList = formatBypassListForChrome(userBypassList);
  console.log('Formatted bypass list for Chrome:', formattedBypassList);

  const config = {
    mode: 'fixed_servers',
    rules: {
      singleProxy: {
        scheme: 'http', // The local proxy server is HTTP
        host: host,
        port: port,
      },
      bypassList: formattedBypassList
    }
  };

  try {
    await new Promise((resolve, reject) => {
      chrome.proxy.settings.set({ value: config, scope: 'regular' }, () => {
        if (chrome.runtime.lastError) {
          console.error('Error setting Chrome proxy:', chrome.runtime.lastError);
          reject(chrome.runtime.lastError);
        } else {
          console.log(`Chrome proxy set to: ${proxyUrl}`);
          resolve();
        }
      });
    });
  } catch (error) {
    console.error('Failed to set Chrome proxy:', error);
    throw error;
  }
}

export async function setSiteSpecificProxy(targetDomain, proxyAddress) {
  if (!proxyAddress) {
    throw new Error('Local proxy address is required for site-specific mode.');
  }

  const normalizedDomain = String(targetDomain || '').trim().toLowerCase().replace(/^www\./, '');
  if (!normalizedDomain) {
    throw new Error('Target domain is required for site-specific mode.');
  }

  const [host, portStr] = String(proxyAddress).trim().split(':');
  const port = Number(portStr);
  if (!host || !/^\d+$/.test(portStr || '') || port < 1 || port > 65535) {
    throw new Error(`Invalid local proxy address: ${proxyAddress}`);
  }
  const safeProxyDirective = `PROXY ${host}:${port}`;

  const pacScript = `function FindProxyForURL(url, host) {
    host = host.toLowerCase().replace(/^www\\./, '');
    if (host === ${JSON.stringify(normalizedDomain)} || host.endsWith(${JSON.stringify('.' + normalizedDomain)})) {
      return ${JSON.stringify(safeProxyDirective)};
    }
    return "DIRECT";
  }`;

  console.log('Using PAC script for site-specific proxy:', pacScript);

  const config = {
    mode: 'pac_script',
    pacScript: {
      data: pacScript
    }
  };

  await new Promise((resolve, reject) => {
    chrome.proxy.settings.set({ value: config, scope: 'regular' }, () => {
      if (chrome.runtime.lastError) {
        console.error('Error setting Chrome proxy with PAC script:', chrome.runtime.lastError);
        reject(chrome.runtime.lastError);
      } else {
        console.log(`Chrome proxy set with PAC script for ${targetDomain} only`);
        resolve();
      }
    });
  });
}

export async function clearChromeProxy() {
  try {
    await new Promise((resolve, reject) => {
      chrome.proxy.settings.clear({ scope: 'regular' }, () => {
        if (chrome.runtime.lastError) {
          console.error('Error clearing Chrome proxy:', chrome.runtime.lastError);
          reject(chrome.runtime.lastError);
        } else {
          console.log('Chrome proxy cleared (using system settings).');
          resolve();
        }
      });
    });
  } catch (error) {
    console.error('Failed to clear Chrome proxy:', error);
    throw error;
  }
}

export async function getChromeProxyStatus() {
  const stored = await getProxyStatus();
  const expectedAddress = stored.localProxyAddress || DEFAULT_LOCAL_PROXY_ADDRESS;

  return new Promise((resolve) => {
    chrome.proxy.settings.get({incognito: false}, (config) => {
      if (chrome.runtime.lastError) {
        resolve({ status: 'error', message: chrome.runtime.lastError.message });
        return;
      }
      let statusText = 'System Settings';
      if (config.value.mode === 'fixed_servers' &&
          config.value.rules &&
          config.value.rules.singleProxy &&
          `${config.value.rules.singleProxy.host}:${config.value.rules.singleProxy.port}` === expectedAddress) {
          statusText = `Active (${expectedAddress})`;
      } else if (config.value.mode === 'pac_script' && stored.siteSpecificMode) {
          statusText = stored.siteSpecificDomain
            ? `Site-specific (${stored.siteSpecificDomain})`
            : 'Site-specific';
      } else if (config.value.mode !== 'system') {
          statusText = `Other (${config.value.mode})`;
      }
      resolve({
        status: 'success',
        proxyStatus: statusText,
        config: config.value,
        localProxyAddress: expectedAddress,
      });
    });
  });
}
