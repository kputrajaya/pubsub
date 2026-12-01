class PubSub {
  constructor(options = {}) {
    const {
      host,
      appKey,
      getData,
      setData,
      subKeyParam = 'k',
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
    if (typeof getData !== 'function') throw new Error('Invalid getData!');
    if (typeof setData !== 'function') throw new Error('Invalid setData!');
    if (onOpen !== undefined && typeof onOpen !== 'function') throw new Error('Invalid onOpen!');
    if (onClose !== undefined && typeof onClose !== 'function') throw new Error('Invalid onClose!');

    let ws, lastJson, pubInterval, subInterval, reconnectTimeout;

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
      lastJson = null;
      pubInterval = setInterval(this.pub, pubFrequency);
      subInterval = setInterval(this.sub, subFrequency);

      const socket = new WebSocket(host);
      ws = socket;
      socket.onopen = (e) => {
        log('Connected');
        try {
          onOpen?.(e);
        } catch (err) {
          console.error('Error in onOpen:', err);
        }
        this.sub();
      };
      socket.onmessage = (e) => {
        log('Receive');
        lastJson = e.data;
        try {
          setData(JSON.parse(lastJson));
        } catch (err) {
          console.error('Error parsing JSON:', err);
        }
      };
      socket.onerror = (e) => {
        console.error('WebSocket error:', e?.message ?? e?.type ?? 'unknown');
        socket.close();
      };
      socket.onclose = (e) => {
        // Ignore sockets already replaced by a newer connection.
        if (socket !== ws) return;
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
      if (ws?.readyState !== WebSocket.OPEN) return;
      const data = getData();
      const currentJson = JSON.stringify(data);
      if (currentJson === lastJson) return;
      log('Publish');
      ws.send(JSON.stringify({ action: 'pub', key, data }));
      lastJson = currentJson;
    };
    this.sub = () => {
      if (ws?.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify({ action: 'sub', key }));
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
