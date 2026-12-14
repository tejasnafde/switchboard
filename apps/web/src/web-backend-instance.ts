import { getRememberBrowserPref } from './lib/browser-key'
import { WebBackend } from './web-backend'

/** Machine lists and preferences outlive the tab only when the browser is remembered. */
export const webBackend = new WebBackend(getRememberBrowserPref() ? localStorage : sessionStorage)
