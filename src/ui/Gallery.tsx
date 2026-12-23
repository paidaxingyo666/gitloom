/** 全部基础控件的各种状态，仅供开发时核对外观与交互。 */
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { formatShortcut, registerActions } from '@/actions/registry';
import { tr } from '@/i18n';
import { openDialog } from '@/state/dialogs';
import type { DialogProps } from '@/state/dialogs';
import './Gallery.css';
import {
  ActionLink, Badge, Banner, Button, Checkbox, choose, ComboBox, confirm, Dialog, DialogHost, DropDownLink, EmptyState, GroupHeader, IconButton, KeyboardHint, Link, messageBox,
  openContextMenu, openMenuAt, Popup, ProgressBar, prompt, RadioGroup, SearchField, Select, Spinner, SplitButton, Splitter, Tabs, TextArea, TextField, Toolbar, Tooltip,
} from './index';
import type { ListItem, MenuEntry, SearchOptions } from './index';

const flags = { tree: true, details: false };

function useGalleryActions(log: (s: string) => void) {
  useEffect(
    () =>
      registerActions(
        { id: 'g.commit', text: () => tr('Commit…', '提交…'), icon: 'commit', shortcut: { mac: 'Mod+K', win: 'Ctrl+K' }, run: () => log('commit') },
        { id: 'g.update', text: () => tr('Update Project…', '更新项目…'), icon: 'update', shortcut: { mac: 'Mod+T', win: 'Ctrl+T' }, run: () => log('update') },
        { id: 'g.push', text: () => tr('Push…', '推送…'), icon: 'push', shortcut: { mac: 'Mod+Shift+K', win: 'Ctrl+Shift+K' }, description: () => tr('Push commits to the remote', '把提交推送到远端'), run: () => log('push') },
        { id: 'g.rollback', text: () => tr('Rollback…', '回滚…'), icon: 'rollback', isEnabled: () => false, run: () => {} },
        { id: 'g.tree', text: () => tr('Group by Directory', '按目录分组'), icon: 'groupByPackage', isChecked: () => flags.tree, run: () => void (flags.tree = !flags.tree) },
        { id: 'g.details', text: () => tr('Show Details', '显示详情'), isChecked: () => flags.details, run: () => void (flags.details = !flags.details) },
        { id: 'g.refresh', text: () => tr('Refresh', '刷新'), icon: 'refresh', run: () => log('refresh') },
        { id: 'g.expand', text: () => tr('Expand All', '全部展开'), icon: 'expandAll', run: () => log('expand') },
        { id: 'g.collapse', text: () => tr('Collapse All', '全部折叠'), icon: 'collapseAll', run: () => log('collapse') },
      ),
    [log],
  );
}

const menu = (log: (s: string) => void): MenuEntry[] => [
  'g.commit',
  'g.push',
  { action: 'g.rollback', disabledReason: tr('No changes to roll back', '没有可回滚的改动') },
  '-',
  { header: tr('View', '视图') },
  'g.tree',
  { action: 'g.details', keepOpen: true },
  '-',
  {
    text: tr('Copy', '复制'),
    icon: 'copy',
    submenu: [
      { text: tr('Copy Revision Number', '复制版本号'), shortcut: formatShortcut('Alt+Shift+Mod+C'), run: () => log('copy') },
      { text: tr('Copy Path', '复制路径'), run: () => log('copyPath') },
      { text: tr('More', '更多'), submenu: async () => [{ text: 'Level 3', run: () => log('level3') }] },
    ],
  },
  { text: tr('Remote', '远端'), trailing: 'origin', run: () => log('remote') },
];

const branches = (): ListItem<string>[] => [
  { value: 'new', text: tr('New Branch…', '新建分支…'), icon: 'add' },
  { value: 'main', text: 'main', icon: 'favorite', trailing: 'origin/main', separatorAbove: tr('Recent', '最近'), children: [{ value: 'checkout', text: tr('Checkout', '检出') }, { value: 'compare', text: tr('Compare', '比较') }] },
  { value: 'feature', text: 'feature/login-form', icon: 'branch', trailing: 'origin/feature/login-form', separatorAbove: tr('Local', '本地') },
  { value: 'locked', text: 'release/2026.1', icon: 'branch', disabled: true },
  ...Array.from({ length: 5000 }, (_, i) => ({ value: `b${i}`, text: `bugfix/ISSUE-${i}-fixSomethingUseful`, icon: 'branch' })),
];

function SampleDialog({ close }: DialogProps<string>) {
  const [name, setName] = useState('feature/');
  const [checked, setChecked] = useState(true);
  const [remote, setRemote] = useState('origin');
  return (
    <Dialog
      title={tr('Create New Branch', '新建分支')}
      sizeKey="gallery"
      width={460}
      minWidth={400}
      okText={tr('Create', '创建')}
      okDisabled={!name}
      okMenu={[{ text: tr('Create and Push', '创建并推送'), run: () => close('push') }]}
      onOk={() => close(name)}
      extraButtons={[{ text: tr('Preview', '预览'), run: () => void messageBox({ title: tr('Preview', '预览'), message: name }) }]}
      onHelp={() => {}}
    >
      <div className="prompt-form">
        <label>{tr('New branch name:', '新分支名称：')}</label>
        <TextField value={name} onChange={setName} autoFocus error={name.endsWith('/') ? tr('Branch name must not end with a slash', '分支名不能以斜杠结尾') : undefined} />
        <Select value={remote} onChange={setRemote} options={['origin', 'upstream'].map((v) => ({ value: v, label: v }))} width={200} />
        <Checkbox checked={checked} onChange={setChecked}>
          {tr('Checkout branch', '检出分支')}
        </Checkbox>
      </div>
    </Dialog>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3>{title}</h3>
      {children}
    </section>
  );
}
const Row = ({ children }: { children: ReactNode }) => <div className="gallery-row">{children}</div>;

export function Gallery() {
  const [log, setLog] = useState('');
  useGalleryActions(setLog);
  const [check, setCheck] = useState<boolean | 'mixed'>('mixed');
  const [radio, setRadio] = useState('merge');
  const [text, setText] = useState('main');
  const [area, setArea] = useState(tr('Fix login form\n\nValidate input before submitting', '修复登录表单\n\n提交前校验输入'));
  const [search, setSearch] = useState('');
  const [opts, setOpts] = useState<SearchOptions>({ matchCase: true, words: false, regex: false });
  const [sel, setSel] = useState('words');
  const [combo, setCombo] = useState('origin/main');
  const [tabs, setTabs] = useState(['LoginForm.tsx', 'styles.css', 'README.md', 'Commit: fix login', 'package.json', 'server.go']);
  const [tab, setTab] = useState('styles.css');
  const [tool, setTool] = useState('log');
  const [popup, setPopup] = useState(false);
  const popupAnchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(true);

  return (
    <div className="gallery" data-tool-window="gallery">
      <div className="gallery-grid">
        <Section title="Button">
          <Row>
            <Button variant="primary">{tr('Commit', '提交')}</Button>
            <Button>{tr('Cancel', '取消')}</Button>
            <Button variant="danger">{tr('Delete', '删除')}</Button>
            <Button variant="success">{tr('Resolve…', '解决…')}</Button>
            <Button variant="link">{tr('Details', '详情')}</Button>
          </Row>
          <Row>
            <Button variant="primary" disabled tooltip={tr('Nothing to commit', '没有可提交的内容')}>
              {tr('Commit', '提交')}
            </Button>
            <Button disabled>{tr('Cancel', '取消')}</Button>
            <Button icon="refresh">{tr('Refresh', '刷新')}</Button>
            <SplitButton variant="primary" menu={['g.push', 'g.commit']} onClick={() => setLog('split')}>
              {tr('Push', '推送')}
            </SplitButton>
            <SplitButton menu={['g.push']}>{tr('Merge', '合并')}</SplitButton>
            <SplitButton menu={['g.push']} disabled>
              {tr('Merge', '合并')}
            </SplitButton>
          </Row>
        </Section>

        <Section title="IconButton / Toolbar">
          <Row>
            <IconButton icon="refresh" text={tr('Refresh', '刷新')} shortcut={formatShortcut('Mod+R')} />
            <IconButton icon="groupByPackage" text={tr('Group', '分组')} checked />
            <IconButton icon="rollback" text={tr('Rollback', '回滚')} disabled />
            <IconButton icon="viewOptions" text={tr('View Options', '视图选项')} dropdown />
            <IconButton icon="fetch_20" size="large" text={tr('Fetch', '获取')} />
            <Tooltip content={tr('Help title', '帮助标题')} shortcut="F1" description={tr('Longer explanation shown below the title.', '显示在标题下方的较长说明。')}>
              <span data-testid="help-tip">HelpTooltip</span>
            </Tooltip>
          </Row>
          <Toolbar label="demo" items={['g.refresh', 'g.rollback', '-', 'g.tree', 'g.details', { icon: 'viewOptions', text: tr('View Options', '视图选项'), menu: ['g.tree', 'g.details'] }, '-', 'g.expand', 'g.collapse']} />
          <div style={{ width: 150 }} data-testid="narrow-toolbar">
            <Toolbar label="narrow" items={['g.refresh', 'g.rollback', '-', 'g.tree', 'g.commit', 'g.push', 'g.update', '-', 'g.expand', 'g.collapse']} />
          </div>
        </Section>

        <Section title="Checkbox / Radio">
          <Row>
            <Checkbox checked={check} onChange={setCheck}>
              {tr('Tri-state', '三态')}
            </Checkbox>
            <Checkbox checked onChange={() => {}}>
              {tr('Checked', '已选')}
            </Checkbox>
            <Checkbox checked={false} onChange={() => {}}>
              {tr('Unchecked', '未选')}
            </Checkbox>
            <Checkbox checked disabled onChange={() => {}}>
              {tr('Disabled', '禁用')}
            </Checkbox>
          </Row>
          <RadioGroup
            value={radio}
            onChange={setRadio}
            options={[
              { value: 'merge', label: tr('Merge incoming changes into the current branch', '将传入的更改合并到当前分支') },
              { value: 'rebase', label: tr('Rebase the current branch on top of incoming changes', '将当前分支变基到传入的更改之上'), comment: tr('Keeps history linear', '保持历史线性') },
              { value: 'off', label: tr('Disabled', '禁用'), disabled: true },
            ]}
          />
        </Section>

        <Section title="TextField / TextArea">
          <Row>
            <TextField value={text} onChange={setText} clearable width={150} aria-label="plain" />
            <TextField value={text} onChange={setText} prefix="branch" width={150} aria-label="prefixed" />
            <TextField value="" onChange={() => {}} placeholder={tr('Placeholder', '占位文字')} width={120} aria-label="empty" />
            <TextField value={tr('Disabled', '禁用')} onChange={() => {}} disabled width={100} aria-label="disabled" />
          </Row>
          <Row>
            <TextField value="feature/" onChange={() => {}} error={tr('Invalid branch name', '分支名无效')} width={150} aria-label="error" />
            <TextField value="release" onChange={() => {}} warning={tr('Branch is protected', '该分支受保护')} width={150} aria-label="warning" />
          </Row>
          <TextArea value={area} onChange={setArea} rows={2} maxRows={6} style={{ width: '100%' }} aria-label="area" />
        </Section>

        <Section title="SearchField / Select / ComboBox">
          <Row>
            <SearchField value={search} onChange={setSearch} options={opts} onOptionsChange={setOpts} historyKey="gallery" onEnter={() => setLog('enter')} width={240} placeholder={tr('Text or hash', '文本或哈希')} />
            <SearchField value={search} onChange={setSearch} width={140} placeholder={tr('Search', '搜索')} />
          </Row>
          <Row>
            <Select
              aria-label="policy"
              value={sel}
              onChange={setSel}
              options={[
                { value: 'words', label: tr('Highlight words', '高亮词') },
                { value: 'lines', label: tr('Highlight lines', '高亮行') },
                { value: 'none', label: tr('Do not highlight', '不高亮'), separatorAbove: true },
              ]}
            />
            <Select value="x" onChange={() => {}} options={[{ value: 'x', label: tr('Disabled', '禁用') }]} disabled />
            <ComboBox aria-label="combo" value={combo} onChange={setCombo} options={['origin/main', 'origin/develop', 'upstream/main', 'v1.0', 'HEAD~1']} width={180} />
          </Row>
        </Section>

        <Section title="Link / Badge / Hint">
          <Row>
            <Link href="https://git-scm.com">git-scm.com</Link>
            <ActionLink onClick={() => setLog('link')}>{tr('Configure…', '配置…')}</ActionLink>
            <ActionLink disabled onClick={() => {}}>
              {tr('Disabled', '禁用')}
            </ActionLink>
            <DropDownLink items={['g.tree', 'g.details']}>{tr('Show options', '显示选项')}</DropDownLink>
          </Row>
          <Row>
            <Badge>{tr('Current', '当前')}</Badge>
            <Badge kind="count">12</Badge>
            <Badge kind="count" color="blue">
              3
            </Badge>
            <Badge kind="dot" />
            <KeyboardHint action="g.push" />
            <KeyboardHint shortcut="Alt+9" boxed />
          </Row>
        </Section>

        <Section title="Popup / Menu / List">
          <Row>
            <Button onClick={(e) => openMenuAt(e.currentTarget, menu(setLog))}>openMenuAt</Button>
            <Button onClick={async (e) => setLog(String(await choose({ title: tr('Git Branches', 'Git 分支'), items: branches(), anchor: e.currentTarget, ad: tr('Type to search', '键入即可搜索') })))}>choose()</Button>
            <Button ref={popupAnchor} onClick={() => setPopup(!popup)}>
              Popup
            </Button>
            <span data-testid="context-area" onContextMenu={(e) => openContextMenu(e, menu(setLog))}>
              {tr('Right-click here', '在此右键')}
            </span>
          </Row>
          {popup && (
            <Popup anchor={popupAnchor} onClose={() => setPopup(false)} resizable gap={4} style={{ width: 260, height: 120 }}>
              <div style={{ padding: 12 }}>
                <TextField value={text} onChange={setText} aria-label="in popup" />
              </div>
            </Popup>
          )}
          <span data-testid="log">{log}</span>
        </Section>

        <Section title="Dialog">
          <Row>
            <Button onClick={async () => setLog(String(await openDialog(SampleDialog, {})))}>Dialog</Button>
            <Button onClick={async () => setLog(String(await confirm({ title: tr('Rollback Changes', '回滚改动'), message: tr('Revert 3 files?', '确定回滚 3 个文件？'), type: 'warning', okText: tr('Rollback', '回滚'), extra: tr('Shelve', '搁置'), doNotAsk: {} })))}>confirm</Button>
            <Button onClick={async () => setLog(String(await prompt({ title: tr('Rename Branch', '重命名分支'), message: tr('New branch name:', '新分支名称：'), value: 'main', validate: (v) => (v.includes(' ') ? tr('No spaces allowed', '不能包含空格') : null) })))}>prompt</Button>
          </Row>
        </Section>

        <Section title="Tabs">
          <Tabs
            label="tool"
            tabs={[{ id: 'log', title: tr('Log', '日志') }, { id: 'console', title: tr('Console', '控制台') }, { id: 'history', title: tr('History: README.md', '历史：README.md'), closable: true }]}
            active={tool}
            onSelect={setTool}
          />
          <Tabs
            label="editor"
            variant="editor"
            tabs={tabs.map((id, i) => ({ id, title: id, icon: i % 2 ? 'ft_css' : 'ft_javaScript', closable: true, italic: i === 3, color: i === 0 ? 'var(--fs-modified)' : undefined }))}
            active={tab}
            onSelect={setTab}
            onClose={(id) => setTabs(tabs.filter((t) => t !== id))}
            onReorder={(a, b) =>
              setTabs((l) => {
                const n = [...l];
                n.splice(b, 0, ...n.splice(a, 1));
                return n;
              })
            }
            contextMenu={(t) => [{ text: tr('Close', '关闭'), run: () => setTabs(tabs.filter((x) => x !== t.id)) }]}
          />
          <Tabs label="dialog" variant="dialog" tabs={[{ id: 'log', title: tr('General', '常规') }, { id: 'console', title: tr('Advanced', '高级') }]} active={tool} onSelect={setTool} />
        </Section>

        <Section title="Splitter">
          <div style={{ height: 90 }} data-testid="splitter">
            <Splitter direction="horizontal" defaultSize={0.4} first={<div className="gallery-pane">A</div>} second={<Splitter direction="vertical" unit="px" fixed="second" minFirst={20} minSecond={20} defaultSize={30} first={<div className="gallery-pane">B</div>} second={<div className="gallery-pane">C</div>} />} />
          </div>
        </Section>

        <Section title="Banner / Progress / Header / Empty">
          <Banner inline type="info" title={tr('Update available', '有可用更新')} actions={[{ text: tr('Update', '更新'), run: () => {} }]} onClose={() => {}}>
            {tr('A newer version of Git can be installed.', '可以安装更新的 Git 版本。')}
          </Banner>
          <Banner type="warning" actions={[{ text: tr('Resolve…', '解决…'), run: () => {} }]}>
            {tr('There are unresolved conflicts', '存在未解决的冲突')}
          </Banner>
          <Banner type="error" onClose={() => {}}>
            {tr('Push rejected', '推送被拒绝')}
          </Banner>
          <Banner type="success">{tr('All conflicts resolved', '全部冲突已解决')}</Banner>
          <div style={{ height: 12 }} />
          <Row>
            <ProgressBar value={0.4} width={140} />
            <ProgressBar value={null} width={140} />
            <ProgressBar value={1} status="ok" width={60} />
            <Spinner />
          </Row>
          <GroupHeader>{tr('Update Method', '更新方式')}</GroupHeader>
          <GroupHeader expanded={open} onToggle={() => setOpen(!open)}>
            {tr('Advanced', '高级')}
          </GroupHeader>
          <EmptyState lines={[tr('No local changes', '没有本地改动'), [{ link: tr('Shelve', '搁置'), onClick: () => {}, shortcut: 'Mod+Shift+H' }]]} />
        </Section>
      </div>
      <DialogHost />
    </div>
  );
}
