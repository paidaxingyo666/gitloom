import { Component } from 'react';
import type { ReactNode } from 'react';
import { tr } from '@/i18n';
import { Button } from '@/ui';
import './ErrorBoundary.css';

interface Props {
  children: ReactNode;
  /** 面板内使用：只替换这一块，其余界面继续可用。 */
  compact?: boolean;
}

/** 渲染异常时显示原因与重试，而不是整窗白屏。 */
export class ErrorBoundary extends Component<Props, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return <Failure title={tr('Something went wrong', '界面出错了')} message={error.stack ?? error.message} retry={() => this.setState({ error: null })} reload={!this.props.compact} />;
  }
}

export function Failure({ title, message, retry, reload }: { title: string; message: string; retry: () => void; reload?: boolean }) {
  return (
    <div className="failure" role="alert">
      <div className="failure-title">{title}</div>
      <pre className="failure-text selectable">{message}</pre>
      <div className="failure-buttons">
        <Button variant="primary" onClick={retry}>{tr('Retry', '重试')}</Button>
        {reload && <Button onClick={() => window.location.reload()}>{tr('Reload Window', '重新加载窗口')}</Button>}
      </div>
    </div>
  );
}
