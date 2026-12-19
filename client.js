window.__ModuleLoader__.load({
  id: 'dsh-fnos-xunying-autosave',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const drives = [['quark','夸克网盘','Quark'],['uc','UC 网盘','UC'],['115','115 网盘','115'],['123','123 云盘','123'],['guangya','光鸭云盘','Guangya'],['tianyi','天翼云盘','Tianyi']];
    const NS = 'fnosXunyingAutosave';
    const PLUGIN_KEY = 'dsh-fnos-xunying-autosave';

    const MESSAGES = {
      title: ['飞牛影视巡影自动转存扩展', 'fnOS Video × Mediary Scout auto-save'],
      intro: [
        '这里填写连接飞牛 NAS、飞牛影视和巡影所需的信息。密码和 Token 只保存在 DeepSeek Harness 的凭据存储中，界面不会显示已保存的值。',
        'Enter the information needed to connect to the fnOS NAS, fnOS Video, and Mediary Scout. Passwords and tokens are stored in the DeepSeek Harness credential store and saved values are not shown here.',
      ],
      sectionNas: ['飞牛 NAS', 'fnOS NAS'],
      nasBaseUrl: ['NAS 地址', 'NAS address'],
      nasBaseUrlHint: ['例如 http://192.168.1.10:5666', 'For example http://192.168.1.10:5666'],
      nasUsername: ['管理员账号', 'Administrator account'],
      nasPassword: ['管理员密码', 'Administrator password'],
      nasPasswordSaved: ['已保存，留空保持不变', 'Saved; leave blank to keep it'],
      nasPasswordEmpty: ['请输入管理员密码', 'Enter the administrator password'],
      nasPasswordHint: [
        '就是飞牛 NAS 管理员登录密码；飞牛影视也用同一个密码，没有单独的“影视密码”',
        'The fnOS NAS administrator login password. fnOS Video uses the same password; there is no separate video password.',
      ],
      mediaBaseUrl: ['飞牛影视地址', 'fnOS Video address'],
      mediaBaseUrlHint: [
        '留空自动使用 NAS 地址 + /v；飞牛影视使用同一个管理员账号和密码登录',
        'Leave blank to use the NAS address + /v; fnOS Video logs in with the same administrator account and password',
      ],
      remoteMountPath: ['远程挂载路径', 'Remote mount path'],
      remoteMountPathHint: ['例如 /vol02/your-mount-folder', 'For example /vol02/your-mount-folder'],
      mediaLibraryName: ['飞牛影视媒体库', 'fnOS Video library'],
      mediaLibraryNameHint: ['例如 电影；留空按路径自动匹配', 'For example Movies; leave blank to match by path'],
      platform: ['网盘平台', 'Cloud drive'], choose: ['请选择平台', 'Choose a drive'],
      advanced: ['高级设置','Advanced'], full: ['已添加全部平台', 'All platforms added'],
      rule: ['最多 6 个监控点，可先新增再选择平台。空行请补选平台或删除。停用仍保留平台，删除后可重新添加。','Add up to six monitors. Choose a drive for each blank row or remove it. Disabled drives stay reserved.'],
      points: ['远程挂载监控点', 'Remote mount monitors'],
      enabled: ['启用', 'Enabled'], add: ['＋ 新增监控点', 'Add monitor'], remove: ['删除', 'Remove'],
      storageId: ['巡影存储编号（可选）', 'Scout storage ID (optional)'],
      storageIdHint: ['填写后按编号定位网盘；留空时通过作品目录查找。', 'Match by storage ID or leave blank to locate the title folder.'],
      defaultStorage: ['默认转存的巡影存储编号（可选）', 'Default Scout storage ID (optional)'],
      sectionXunying: ['巡影（Mediary Scout）', 'Mediary Scout'],
      xunyingBaseUrl: ['巡影地址', 'Mediary Scout address'],
      xunyingBaseUrlHint: ['例如 http://192.168.1.10:3000', 'For example http://192.168.1.10:3000'],
      xunyingToken: ['Agent API Token', 'Agent API token'],
      xunyingTokenSaved: ['已保存，留空保持不变', 'Saved; leave blank to keep it'],
      xunyingTokenEmpty: ['请输入巡影 Agent API Token', 'Enter the Mediary Scout Agent API token'],
      xunyingRootFolder: ['巡影媒体根目录', 'Mediary Scout media root'],
      xunyingRootFolderHint: ['默认 Mediary Scout', 'Defaults to Mediary Scout'],
      sectionFlow: ['获取规则', 'Acquisition rules'],
      defaultSeasonMode: ['未指定季数时（仅一季自动获取，多季或未知按下方规则）', 'When unspecified (single-season shows are automatic)'],
      seasonFirst: ['只获取第 1 季', 'Only season 1'],
      seasonAll: ['获取全部季', 'All seasons'],
      seasonAsk: ['先询问用户', 'Ask the user first'],
      save: ['保存设置', 'Save settings'],
      test: ['测试连接', 'Test connection'],
      testing: ['正在测试…', 'Testing…'],
      saving: ['正在保存…', 'Saving…'],
      saved: ['设置已保存。', 'Settings saved.'],
      testPassed: ['连接测试通过。', 'Connection tests passed.'],
      testFailed: ['部分连接测试未通过。', 'Some connection tests failed.'],
      loadFailed: ['无法读取设置：', 'Could not load settings: '],
      saveFailed: ['保存失败：', 'Save failed: '],
      testError: ['测试失败：', 'Test failed: '],
      loading: ['正在加载设置…', 'Loading settings…'],
      noChecks: ['未返回测试结果', 'No test result returned'],
      secretsSaved: ['已保存', 'Saved'],
      secretsNotSet: ['未设置', 'Not set'],
      retry: ['重试', 'Retry'],
      hiddenNote: [
        '测试连接不会保存设置；保存后才会生效。测试里“飞牛影视登录成功”就表示已经能访问飞牛影视，不需要单独的影视密码或触发指令。',
        'Testing does not save settings; click Save to apply them. A “fnOS Video login succeeded” check means the video service is already accessible; no separate video password or trigger command is needed.',
      ],
    };

    function buildDictionary() {
      const zh = {};
      const en = {};
      for (const key of Object.keys(MESSAGES)) {
        zh[key] = MESSAGES[key][0];
        en[key] = MESSAGES[key][1];
      }
      return { zh, en };
    }

    let localeApi = null;
    let t = (key) => key;
    let summaryText = '';

    const buttonStyle = {
      boxSizing: 'border-box',
      height: 34,
      padding: '0 14px',
      borderRadius: 8,
      border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.35))',
      background: 'transparent',
      color: 'var(--dsw-alias-label-primary, inherit)',
      font: 'inherit',
      fontSize: 13,
      cursor: 'pointer',
    };

    const styles = {
      page: {
        display: 'flex',
        flexDirection: 'column',
        gap: 14,
        fontSize: 13,
        color: 'var(--dsw-alias-label-primary, inherit)',
      },
      lead: {
        margin: 0,
        fontSize: 13,
        lineHeight: '20px',
        color: 'var(--dsw-alias-label-secondary, #666)',
      },
      section: {
        border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.28))',
        borderRadius: 12,
        padding: '14px 16px',
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
      },
      sectionTitle: {
        margin: 0,
        fontSize: 14,
        fontWeight: 600,
        color: 'var(--dsw-alias-label-primary, inherit)',
      },
      grid: {
        display: 'flex',
        flexWrap: 'wrap',
        gap: 12,
      },
      field: {
        display: 'flex',
        flexDirection: 'column',
        gap: 5,
        flex: '1 1 240px',
        minWidth: 0,
        fontSize: 12,
        color: 'var(--dsw-alias-label-secondary, #666)',
      },
      labelRow: {
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        justifyContent: 'space-between',
      },
      input: {
        boxSizing: 'border-box',
        width: '100%',
        height: 36,
        padding: '0 10px',
        borderRadius: 8,
        border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.32))',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary, inherit)',
        font: 'inherit',
        fontSize: 14,
        outline: 'none',
      },
      hint: {
        fontSize: 11,
        lineHeight: '16px',
        color: 'var(--dsw-alias-label-tertiary, #888)',
      },
      actions: {
        display: 'flex',
        flexWrap: 'wrap',
        gap: 10,
        alignItems: 'center',
      },
      button: buttonStyle,
      buttonDisabled: {
        ...buttonStyle,
        opacity: 0.55,
        cursor: 'default',
      },
      message: {
        margin: 0,
        fontSize: 12,
        color: 'var(--dsw-alias-state-success-primary, #1a7f37)',
      },
      error: {
        margin: 0,
        fontSize: 12,
        color: 'var(--dsw-alias-state-error-primary, #d93025)',
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
      },
      checks: {
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        padding: '10px 12px',
        borderRadius: 10,
        border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.24))',
      },
      checkRow: {
        display: 'flex',
        gap: 8,
        fontSize: 12,
        lineHeight: '18px',
        alignItems: 'flex-start',
      },
    };

    function useTranslate() {
      const [, setTick] = React.useState(0);
      React.useEffect(() => {
        if (!localeApi || typeof localeApi.subscribe !== 'function') return undefined;
        return localeApi.subscribe(() => {
          if (typeof localeApi.bind === 'function') t = localeApi.bind(NS);
          setTick((value) => value + 1);
        });
      }, []);
      return t;
    }

    function pluginURL(relative) {
      const base = document.baseURI.endsWith('/') ? document.baseURI : `${document.baseURI}/`;
      return new URL(relative, base).href;
    }

    function Field(props) {
      return h(
        'label',
        { style: styles.field },
        h('span', { style: styles.labelRow }, h('span', null, props.label), props.badge || null),
        props.children,
        props.hint ? h('span', { style: styles.hint }, props.hint) : null,
      );
    }

    function Section(props) {
      return h(
        'section',
        { style: styles.section },
        h('h3', { style: styles.sectionTitle }, props.title),
        props.children,
      );
    }

    function SecretBadge(props) {
      return h(
        'span',
        {
          style: {
            fontSize: 11,
            color: props.configured
              ? 'var(--dsw-alias-state-success-primary, #1a7f37)'
              : 'var(--dsw-alias-label-tertiary, #888)',
          },
        },
        props.configured ? props.t('secretsSaved') : props.t('secretsNotSet'),
      );
    }

    function CheckList(props) {
      const checks = Array.isArray(props.checks) ? props.checks : [];
      if (checks.length === 0) return null;
      return h(
        'div',
        { style: styles.checks, role: 'status' },
        checks.map((check, index) => h(
          'div',
          { key: index, style: styles.checkRow },
          h('span', {
            style: {
              color: check.ok
                ? 'var(--dsw-alias-state-success-primary, #1a7f37)'
                : 'var(--dsw-alias-state-error-primary, #d93025)',
              fontWeight: 700,
            },
          }, check.ok ? '✓' : '✗'),
          h('span', null, check.message || props.t('noChecks')),
        )),
      );
    }

    function SummaryView() {
      const translate = useTranslate();
      return h('span', null, summaryText || translate('intro'));
    }

    function SettingsPage() {
      const translate = useTranslate();
      const [form, setForm] = React.useState(null);
      const [secrets, setSecrets] = React.useState({});
      const [loading, setLoading] = React.useState(true);
      const [error, setError] = React.useState('');
      const [message, setMessage] = React.useState('');
      const [saving, setSaving] = React.useState(false);
      const [testing, setTesting] = React.useState(false);
      const [checks, setChecks] = React.useState([]);
      const [reloadKey, setReloadKey] = React.useState(0);

      React.useEffect(() => {
        let cancelled = false;
        setLoading(true);
        setError('');
        (async () => {
          try {
            const response = await fetch(pluginURL('fnos-xunying-autosave/settings'), {
              credentials: 'same-origin',
              cache: 'no-store',
              headers: { Accept: 'application/json' },
            });
            const data = await response.json().catch(() => null);
            if (!response.ok || !data || !data.ok) {
              throw new Error(data && data.error ? data.error : `HTTP ${response.status}`);
            }
            if (cancelled) return;
            setForm({ ...data.settings, nasPassword: '', xunyingToken: '' });
            setSecrets(data.secrets || {});
            summaryText = data.summary || '';
          } catch (err) {
            if (!cancelled) {
              setError(translate('loadFailed') + (err instanceof Error ? err.message : String(err)));
            }
          } finally {
            if (!cancelled) setLoading(false);
          }
        })();
        return () => { cancelled = true; };
      }, [reloadKey]);

      if (loading && !form) {
        return h('p', { style: styles.lead }, translate('loading'));
      }
      if (!form) {
        return h(
          'div',
          { style: styles.section },
          h('p', { style: styles.error }, error || translate('loadFailed')),
          h('button', {
            type: 'button',
            style: styles.button,
            onClick: () => setReloadKey((value) => value + 1),
          }, translate('retry')),
        );
      }

      const update = (field) => (event) => {
        const value = event.target.value;
        setForm((previous) => previous ? { ...previous, [field]: value } : previous);
      };

      const points = form.monitorPoints?.length ? form.monitorPoints : [{ enabled: true, remoteMountPath: form.remoteMountPath,
        mediaLibraryName: form.mediaLibraryName, xunyingRootFolder: form.xunyingRootFolder, storageId: form.xunyingStorageId }];
      const available = drives.filter(([id]) => !points.some(p => p.platform === id));
      const canAdd = available.length > 0 && points.length < drives.length;
      const changePoints = monitorPoints => { setChecks([]); setMessage(''); setForm(prev => ({ ...prev, monitorPoints })); };
      const patchPoint = (index, fields) => changePoints(points.map((p,i) => i === index ? { ...p, ...fields } : p));
      const settingsPayload = () => {
        const { nasPassword: _password, xunyingToken: _token, ...rest } = form;
        return { ...rest, monitorPoints: points };
      };

      const save = async () => {
        setSaving(true);
        setError('');
        setMessage('');
        setChecks([]);
        try {
          const response = await fetch(pluginURL('fnos-xunying-autosave/settings'), {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({
              settings: settingsPayload(),
              nasPassword: form.nasPassword,
              xunyingToken: form.xunyingToken,
            }),
          });
          const data = await response.json().catch(() => null);
          if (!response.ok || !data || !data.ok) {
            throw new Error(data && data.error ? data.error : `HTTP ${response.status}`);
          }
          setForm({ ...data.settings, nasPassword: '', xunyingToken: '' });
          setSecrets(data.secrets || {});
          summaryText = data.summary || '';
          setMessage(translate('saved'));
        } catch (err) {
          setError(translate('saveFailed') + (err instanceof Error ? err.message : String(err)));
        } finally {
          setSaving(false);
        }
      };

      const test = async () => {
        setTesting(true);
        setError('');
        setMessage('');
        setChecks([]);
        try {
          const response = await fetch(pluginURL('fnos-xunying-autosave/test'), {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({
              settings: settingsPayload(),
              nasPassword: form.nasPassword,
              xunyingToken: form.xunyingToken,
            }),
          });
          const data = await response.json().catch(() => null);
          if (!response.ok || !data) {
            throw new Error(data && data.error ? data.error : `HTTP ${response.status}`);
          }
          setChecks(Array.isArray(data.checks) ? data.checks : []);
          setMessage(data.ok ? translate('testPassed') : translate('testFailed'));
        } catch (err) {
          setError(translate('testError') + (err instanceof Error ? err.message : String(err)));
        } finally {
          setTesting(false);
        }
      };

      const passwordConfigured = Boolean(secrets?.nasPassword?.configured);
      const tokenConfigured = Boolean(secrets?.xunyingToken?.configured);

      return h(
        'div',
        { style: styles.page },
        h('p', { style: styles.lead }, translate('intro')),
        h(
          Section,
          { title: translate('sectionNas') },
          h(
            'div',
            { style: styles.grid },
            h(
              Field,
              { label: translate('nasBaseUrl'), hint: translate('nasBaseUrlHint') },
              h('input', {
                style: styles.input,
                type: 'url',
                value: form.nasBaseUrl ?? '',
                onChange: update('nasBaseUrl'),
                placeholder: 'http://192.168.1.10:5666',
                spellCheck: false,
                autoComplete: 'off',
              }),
            ),
            h(
              Field,
              { label: translate('nasUsername') },
              h('input', {
                style: styles.input,
                type: 'text',
                value: form.nasUsername ?? '',
                onChange: update('nasUsername'),
                autoComplete: 'username',
                spellCheck: false,
              }),
            ),
            h(
              Field,
              {
                label: translate('nasPassword'),
                hint: translate('nasPasswordHint'),
                badge: h(SecretBadge, { configured: passwordConfigured, t: translate }),
              },
              h('input', {
                style: styles.input,
                type: 'password',
                value: form.nasPassword ?? '',
                onChange: update('nasPassword'),
                placeholder: passwordConfigured ? translate('nasPasswordSaved') : translate('nasPasswordEmpty'),
                autoComplete: 'new-password',
              }),
            ),
            h(
              Field,
              { label: translate('mediaBaseUrl'), hint: translate('mediaBaseUrlHint') },
              h('input', {
                style: styles.input,
                type: 'url',
                value: form.mediaBaseUrl ?? '',
                onChange: update('mediaBaseUrl'),
                placeholder: 'http://192.168.1.10:5666/v',
                spellCheck: false,
                autoComplete: 'off',
              }),
            ),
          ),
        ),
        h(Section, { title: `${translate('points')} · ${points.length}/${drives.length}` },
          h('p', { style: styles.lead }, translate('rule')),
          points.map((point, index) => {
            const field = key => h(Field, { key, label: translate(key), hint: translate(key + 'Hint') },
              h('input', { type: 'text', style: styles.input, value: point[key] || '', spellCheck: false,
                onChange: e => patchPoint(index, { [key]: e.target.value }) }));
            return h('div', { key: index, style: styles.section },
              h('div', { style: styles.labelRow },
                h('label', null, h('input', { type: 'checkbox', checked: point.enabled !== false,
                  onChange: e => patchPoint(index, { enabled: e.target.checked }) }), ` ${translate('enabled')} #${index+1}`),
                h('button', { type: 'button', style: styles.button, disabled: points.length === 1,
                  onClick: () => changePoints(points.filter((_, i) => i !== index)) }, translate('remove'))),
              h('div', { style: styles.grid },
                h(Field, { label: translate('platform') },
                  h('select', { style: styles.input, value: point.platform || '', onChange: e =>
                    patchPoint(index, { platform: e.target.value, storageId: point.platform ? '' : point.storageId }) },
                    h('option', { value: '', disabled: true }, translate('choose')),
                    drives.filter(d => d[0] === point.platform || available.includes(d)).map(([id,zh,en]) =>
                      h('option', { key: id, value: id }, translate('platform') === '网盘平台' ? zh : en)))),
                field('remoteMountPath'), field('mediaLibraryName')),
              h('details', null, h('summary', { style: { cursor: 'pointer' } }, translate('advanced')),
                h('div', { style: { ...styles.grid, marginTop: 10 } }, field('xunyingRootFolder'), field('storageId'))));
          }),
          h('button', { type: 'button', disabled: !canAdd, style: canAdd ? styles.button : styles.buttonDisabled,
            onClick: () => canAdd && changePoints([...points, { platform: '', enabled: true, xunyingRootFolder: 'Mediary Scout' }]) },
            translate(canAdd ? 'add' : 'full')),
          h('details', null, h('summary', { style: { cursor: 'pointer' } }, translate('advanced')),
            h(Field, { label: translate('defaultStorage') }, h('input', { style: styles.input, value: form.xunyingStorageId || '', onChange: update('xunyingStorageId') })))),
        h(
          Section,
          { title: translate('sectionXunying') },
          h(
            'div',
            { style: styles.grid },
            h(
              Field,
              { label: translate('xunyingBaseUrl'), hint: translate('xunyingBaseUrlHint') },
              h('input', {
                style: styles.input,
                type: 'url',
                value: form.xunyingBaseUrl ?? '',
                onChange: update('xunyingBaseUrl'),
                placeholder: 'http://192.168.1.10:3000',
                spellCheck: false,
                autoComplete: 'off',
              }),
            ),
            h(
              Field,
              {
                label: translate('xunyingToken'),
                badge: h(SecretBadge, { configured: tokenConfigured, t: translate }),
              },
              h('input', {
                style: styles.input,
                type: 'password',
                value: form.xunyingToken ?? '',
                onChange: update('xunyingToken'),
                placeholder: tokenConfigured ? translate('xunyingTokenSaved') : translate('xunyingTokenEmpty'),
                autoComplete: 'off',
              }),
            ),

          ),
        ),
        h(
          Section,
          { title: translate('sectionFlow') },
          h(
            'div',
            { style: styles.grid },
            h(
              Field,
              { label: translate('defaultSeasonMode') },
              h('select', {
                style: styles.input,
                value: form.defaultSeasonMode ?? 'ask',
                onChange: update('defaultSeasonMode'),
              },
              h('option', { value: 'first' }, translate('seasonFirst')),
              h('option', { value: 'all' }, translate('seasonAll')),
              h('option', { value: 'ask' }, translate('seasonAsk'))),
            ),
          ),
        ),
        h(
          'div',
          { style: styles.actions },
          h('button', {
            type: 'button',
            style: saving || testing ? styles.buttonDisabled : styles.button,
            disabled: saving || testing,
            onClick: save,
          }, saving ? translate('saving') : translate('save')),
          h('button', {
            type: 'button',
            style: saving || testing ? styles.buttonDisabled : styles.button,
            disabled: saving || testing,
            onClick: test,
          }, testing ? translate('testing') : translate('test')),
        ),
        h('p', { style: styles.hint }, translate('hiddenNote')),
        message ? h('p', { style: styles.message }, message) : null,
        error ? h('p', { style: styles.error }, error) : null,
        h(CheckList, { checks, t: translate }),
      );
    }

    function SettingsSlot(props) {
      if (props && props.view === 'summary') return h(SummaryView);
      return h(SettingsPage);
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        localeApi = ctx.locale || null;
        if (localeApi) {
          const register = () => localeApi.register(NS, buildDictionary());
          if (typeof ctx.effect === 'function') ctx.effect(register, 'fnos-xunying-autosave: locale');
          else register();
          if (typeof localeApi.bind === 'function') t = localeApi.bind(NS);
        }
        const install = () => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: PLUGIN_KEY,
        }, SettingsSlot));
        if (typeof ctx.effect === 'function') ctx.effect(install, 'fnos-xunying-autosave: settings slot');
        else install();
      },
    };
  },
});
