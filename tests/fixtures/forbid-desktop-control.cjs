// Reject UI fallback in a diagnostic child before it can touch the real desktop.
const desktop=require('../../lib/desktop.cjs');
desktop.command=async()=>{throw new Error('probe_desktop_fallback_forbidden');};
