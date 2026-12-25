import { useEffect, useState } from 'react';
import { FlaskConical, Moon, Plug, Sun, Unplug } from 'lucide-react';
import { BrandLogo } from '../../components/BrandLogo';
import { Badge } from '../../components/exposure/ui';
import { AiTaskTab } from './AiTaskTab';
import { labApi, STATIC_DEMO, type ServiceState } from './api';
import { IncidentTab } from './IncidentTab';
import { SketchTab } from './SketchTab';
import './lab.css';

const TABS = [['sketch', '流程速写'], ['ai', 'AI 任务'], ['incident', '异常值班']] as const;
type Tab = (typeof TABS)[number][0];

/** 能力实验室：本机开发时可连接 AI 服务；部署到网站的版本只用样本数据 */
export function LabDemo() {
    const params = new URLSearchParams(location.search);
    const [tab, setTab] = useState<Tab>(TABS.find(([k]) => k === params.get('tab'))?.[0] ?? 'sketch');
    const [theme, setTheme] = useState<'dark' | 'light'>(params.get('theme') === 'light' ? 'light' : 'dark');
    const [service, setService] = useState<ServiceState>({ online: false });
    useEffect(() => {
        labApi.info().then((i) => setService({ online: true, model: i.model }), () => setService({ online: false }));
    }, []);

    return (
        <div className="lab" data-mode={theme} data-brand="orange">
            <header className="lab-top">
                <BrandLogo size={22} />
                <strong>能力实验室</strong>
                <Badge tone="neutral" icon={FlaskConical} title="原型阶段，接口和界面都可能变化，不在 npm 包内">实验能力</Badge>
                <nav role="tablist" aria-label="能力">
                    {TABS.map(([k, label]) => <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => setTab(k)}>{label}</button>)}
                </nav>
                <span className="lab-grow" />
                {service.online ? <Badge tone="success" icon={Plug}>{service.model ? `已连接 · ${service.model}` : '已连接 · 未配置模型'}</Badge> : <Badge tone="neutral" icon={Unplug}>{STATIC_DEMO ? '样本数据' : 'AI worker 未连接'}</Badge>}
                <button type="button" className="lab-icon" aria-label={theme === 'dark' ? '切换浅色' : '切换深色'} onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}>
                    {theme === 'dark' ? <Sun size={16} strokeWidth={1.75} aria-hidden="true" /> : <Moon size={16} strokeWidth={1.75} aria-hidden="true" />}
                </button>
            </header>
            {/* 切换标签不丢失正在编辑的内容 */}
            <main hidden={tab !== 'sketch'}><SketchTab service={service} /></main>
            <main hidden={tab !== 'ai'}><AiTaskTab service={service} /></main>
            <main hidden={tab !== 'incident'}><IncidentTab service={service} /></main>
        </div>
    );
}
