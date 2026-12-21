import io from 'socket.io-client'

const defaultBase = (() => {
  if (typeof window !== 'undefined') {
    const { protocol, hostname } = window.location
    if (import.meta.env.DEV) {
      return `${protocol}//${hostname}:4000`
    }
    if (
      hostname === 'avapartner.app' ||
      hostname === 'www.avapartner.app' ||
      hostname.endsWith('.vercel.app')
    ) {
      return 'https://avapartner.up.railway.app'
    }
    return ''
  }
  return 'http://localhost:4000'
})()

const API_BASE = import.meta.env.VITE_API_BASE || defaultBase

export const socket = io(API_BASE, {
  transports: ['websocket', 'polling'],
  autoConnect: true,
  reconnection: true,
  reconnectionAttempts: Infinity,
  reconnectionDelay: 1000,
  reconnectionDelayMax: 5000
})
