const visitor = Object.freeze({name:'', manager:false, demoIdentity:false});
const trialManager = '本机负责人';

export function accountName(value) {
  return typeof value === 'string' && value === value.trim() && value.length > 0 &&
    value.length <= 80 && !/[\u0000-\u001f\u007f:]/u.test(value);
}

export function basicCredentials(header) {
  if (!/^Basic /i.test(header || '')) return null;
  try {
    const bytes = Uint8Array.from(atob(header.slice(6)), ch => ch.charCodeAt(0));
    const login = new TextDecoder('utf-8', {fatal:true}).decode(bytes);
    const split = login.indexOf(':');
    const name = login.slice(0, split);
    return split > 0 && accountName(name) ? {name, password:login.slice(split+1)} : null;
  } catch { return null; }
}

export function signedInViewer(name, managerName) {
  return {name, manager:name === managerName, demoIdentity:false};
}

export function localTrialViewer(encodedName) {
  if (encodedName === undefined) return {name:trialManager, manager:true, demoIdentity:true};
  try {
    const name = decodeURIComponent(encodedName);
    if (accountName(name)) return {name, manager:name === trialManager, demoIdentity:true};
  } catch { /* Malformed trial names cannot select a member. */ }
  return null;
}

export function readOnlyViewer() { return visitor; }
