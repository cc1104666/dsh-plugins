;(function () {
  const loader = window.__ModuleLoader__ || window.ModuleLoader;
  if (!loader) return;
  loader.load({ id: 'dsh-model-pool', factory: (require) => {
    const React = require('react');
    const panels = new Map();
    const listeners = new Set();
    let panelVersion = 0;
    const notify = () => { panelVersion++; for (const listener of listeners) listener(); };
    const subscribe = listener => { listeners.add(listener); return () => listeners.delete(listener); };
    const providers = [['dsh-connect-workbuddy', 'WorkBuddy'], ['dsh-connect-trae', 'Trae'], ['dsh-notrack', 'NoTrack'], ['dsh-lightvela', 'LightVela'], ['dsh-teleai', 'TeleAI 星辰']];
    function UnifiedPanel(props) {
      const [tab, setTab] = React.useState('pool');
      React.useSyncExternalStore(subscribe, () => panelVersion);
      const entry = panels.get(tab);
      return React.createElement('section', { style: { padding: 16, minWidth: 0 } },
        React.createElement('h2', null, '统一模型池'),
        React.createElement('div', { role: 'tablist', style: { display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 16 } },
          [['pool', '模型池与统一出口'], ...providers].map(([id, label]) => React.createElement('button', { key: id, role: 'tab', 'aria-selected': tab === id, onClick: () => setTab(id) }, label))),
        tab === 'pool' ? React.createElement(PoolLink) : entry ? React.createElement(entry.Component, { ...props, ...entry.options.inject?.() }) : React.createElement('p', null, '平台界面正在加载，请稍候。'));
    }
    function PoolLink() {
      const [error, setError] = React.useState('');
      const open = async () => {
        const popup = window.open('about:blank', '_blank');
        try {
          const response = await fetch('/plugins/dsh-model-pool/manager');
          if (!response.ok) throw new Error('管理入口不可用，请重启 DSH');
          const data = await response.json();
          if (popup) popup.location.href = data.url;
          else setError('请允许弹出窗口，或打开 http://127.0.0.1:44110/');
        } catch (failure) { popup?.close(); setError(failure.message); }
      };
      return React.createElement('div', { style: { padding: 12 } }, React.createElement('button', { onClick: open }, '统一模型池：管理平台与模型'), error && React.createElement('p', null, error));
    }
    return { name: 'dsh-model-pool-client', inject: ['slots'], apply(ctx) {
      for (const [id] of providers) {
        const factory = providerFactories.get(id);
        if (!factory) throw new Error('缺少内置平台界面：' + id);
        const plugin = factory(require);
        ctx.plugin({ ...plugin, apply(childCtx) {
          const slots = new Proxy(childCtx.slots, { get(target, key) {
            if (key !== 'register') { const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value; }
            return (options, Component) => {
              const dispose = target.register(options, Component);
              if (options.name !== 'settings.section' && options.name !== 'plugins.bundle.config') return dispose;
              const entry = { options, Component };
              panels.set(id, entry); notify();
              return () => { if (panels.get(id) === entry) { panels.delete(id); notify(); } return dispose(); };
            };
          } });
          const context = new Proxy(childCtx, { get(target, key) { return key === 'slots' ? slots : Reflect.get(target, key); } });
          return plugin.apply(context);
        } });
      }
      ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({ name: 'conversation.composer.dock', id: 'dsh-model-pool-dock', order: 46 }, PoolLink));
      ctx.slots.inject('settings.section', () => ctx.slots.register({ name: 'settings.section', id: 'dsh-model-pool', order: 29, label: '统一模型池' }, UnifiedPanel));
      for (const key of ['dsh-model-pool', 'include:dsh-model-pool']) {
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({ name: 'plugins.bundle.config', key, priority: 35 }, UnifiedPanel));
        ctx.slots.inject('plugins.row.config', () => ctx.slots.register({ name: 'plugins.row.config', key: `${key}#${key}`, priority: 35 }, UnifiedPanel));
      }
    } };
  } });
})();
