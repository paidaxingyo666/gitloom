import { registerActions } from '@/actions/registry';
import { provide } from '@/services';
import { diffActions } from './actions';
import { openDiff, updateDiffPreview } from './open';
import { watchCtrl } from './viewer';

watchCtrl();
registerActions(...diffActions());
provide({ openDiff, updateDiffPreview });
