class PubSub {
  constructor(options = {}) {
    const {
      host,
      appKey,
      getData,
      setData,
      subKeyParam = 'k',
      readOnly = false,
      pubFrequency = 1000,
      subFrequency = 30000,
      reconnectDelay = 2000,
      onOpen,
      onClose,
      debug = false,
    } = options;

    // Validate options
    if (!host) throw new Error('Invalid host!');
    if (!appKey) throw new Error('Invalid appKey!');
    if (!readOnly && typeof getData !== 'function') throw new Error('Invalid getData!');
    if (typeof setData !== 'function') throw new Error('Invalid setData!');
    if (onOpen !== undefined && typeof onOpen !== 'function') throw new Error('Invalid onOpen!');
    if (onClose !== undefined && typeof onClose !== 'function') throw new Error('Invalid onClose!');

    let socket, lastSentJson, lastReceivedJson, everSynced, dirty = false, pubInterval, subInterval, reconnectTimeout;

    // Helpers
    const log = (...args) => {
      if (debug) console.log(...args);
    };
    const getParam = (name) => {
      try {
        const params = new URLSearchParams(window.location.search);
        return params.get(name);
      } catch (err) {
        console.error('Error parsing URL params:', err);
        return null;
      }
    };
    const cleanup = () => {
      if (pubInterval) {
        clearInterval(pubInterval);
        pubInterval = null;
      }
      if (subInterval) {
        clearInterval(subInterval);
        subInterval = null;
      }
      if (reconnectTimeout) {
        clearTimeout(reconnectTimeout);
        reconnectTimeout = null;
      }
    };
    const connect = () => {
      cleanup();
      lastSentJson = null;
      if (!readOnly) pubInterval = setInterval(this.pub, pubFrequency);
      subInterval = setInterval(this.sub, subFrequency);

      const curSocket = new WebSocket(host);
      socket = curSocket;
      curSocket.onopen = (e) => {
        log('Connected');
        try {
          onOpen?.(e);
        } catch (err) {
          console.error('Error in onOpen:', err);
        }
        let publishFirst = dirty;
        if (!publishFirst && everSynced) {
          try {
            publishFirst = JSON.stringify(getData()) !== lastReceivedJson;
          } catch (err) {
            console.error('Error forming JSON:', err);
          }
        }
        if (publishFirst && !readOnly) this.pub();
        this.sub();
      };
      curSocket.onmessage = (e) => {
        log('Receive');
        try {
          const data = JSON.parse(e.data);
          lastReceivedJson = JSON.stringify(data);
          everSynced = true;
          setData(data);
        } catch (err) {
          console.error('Error parsing JSON:', err);
        }
      };
      curSocket.onerror = (e) => {
        console.error('WebSocket error:', e?.message ?? e?.type ?? 'unknown');
        curSocket.close();
      };
      curSocket.onclose = (e) => {
        // Ignore a socket that a newer connection has replaced.
        if (curSocket !== socket) return;
        log('Disconnected:', e.reason);
        cleanup();
        try {
          onClose?.(e);
        } catch (err) {
          console.error('Error in onClose:', err);
        }
        reconnectTimeout = setTimeout(connect, reconnectDelay);
      };
    };

    const subKey = getParam(subKeyParam);
    const key = `${appKey}:${subKey}`;

    // Methods and properties
    this.pub = () => {
      if (readOnly) return;
      if (socket?.readyState !== WebSocket.OPEN) {
        dirty = true;
        return;
      }
      let data, currentJson;
      try {
        data = getData();
        currentJson = JSON.stringify(data);
      } catch (err) {
        console.error('Error forming JSON:', err);
        return;
      }
      if (currentJson === lastSentJson || currentJson === lastReceivedJson) return;
      log('Publish');
      socket.send(JSON.stringify({ action: 'pub', key, data }));
      lastSentJson = currentJson;
      dirty = false;
    };
    this.sub = () => {
      if (socket?.readyState !== WebSocket.OPEN) return;
      socket.send(JSON.stringify({ action: 'sub', key }));
    };
    this.active = !!subKey;
    this.key = subKey;

    // Initialize
    if (this.active) {
      connect();
    }
  }
}

window.PubSub = PubSub;
