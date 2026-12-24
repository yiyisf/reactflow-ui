import { createRoot } from 'react-dom/client';
import '../../index.css';
import '../../styles/tokens.css';
import { LabDemo } from './LabDemo';

createRoot(document.getElementById('root')!).render(<LabDemo />);
