/** 写回合并结果；文件被改过或编码表示不了时由用户决定，返回 null 表示继续合并。 */
import { toRpcError } from '@/api/client';
import { tr } from '@/i18n';
import { confirm } from '@/ui';

interface Format {
  encoding: string;
  bom: boolean;
}

export async function saveMerged<T>(format: Format, save: (format: Format, overwrite: boolean) => Promise<T>): Promise<T | null> {
  let overwrite = false;
  for (;;) {
    try {
      return await save(format, overwrite);
    } catch (e) {
      const err = toRpcError(e);
      if (err.code === 'fileChanged') {
        const ok = await confirm({
          title: tr('File Changed on Disk', '磁盘上的文件已更改'),
          message: tr('The file was changed after the merge had been started. Overwrite it with the merge result?', '开始合并后文件又被修改过。要用合并结果覆盖它吗？'),
          okText: tr('Overwrite', '覆盖'),
          cancelText: tr('Continue Merge', '继续合并'),
          type: 'warning',
        });
        if (!ok) return null;
        overwrite = true;
      } else if (err.code === 'unencodable' && format.encoding !== 'UTF-8') {
        const ok = await confirm({
          title: tr('Cannot Save in Current Encoding', '无法以当前编码保存'),
          message: tr(`The result contains characters that cannot be represented in ${format.encoding}. Save the file in UTF-8?`, `结果中有 ${format.encoding} 无法表示的字符。要改用 UTF-8 保存吗？`),
          okText: tr('Save in UTF-8', '以 UTF-8 保存'),
          cancelText: tr('Continue Merge', '继续合并'),
          type: 'warning',
        });
        if (!ok) return null;
        format = { encoding: 'UTF-8', bom: false };
      } else if (err.code === 'notConflicted') throw e;
      else throw new Error(tr(`Error saving merged data: ${err.message}`, `保存合并结果时出错：${err.message}`));
    }
  }
}
