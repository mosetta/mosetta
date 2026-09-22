// The workbench's uploader: a File from a settings form → base64 → the content module's
// uploadMedia action → the picture's public URL. Registered ONCE in the workbench container under
// MEDIA_UPLOAD_TOKEN; a hosted form (an Image block's facet) finds it through the parent chain.
import { DiContainer } from '@distrojs/di';
import { MEDIA_UPLOAD_TOKEN } from '@distrojs/react';
import type { IModuleReference } from '@distrojs/core';
import { ensureServerActionClient } from '@distrojs/server-action/client';
import { fullServerModuleId, SERVER_ACTION_EXECUTOR_TOKEN } from '@distrojs/server-action/core';
import { isAllowedMediaType, MAX_MEDIA_BYTES } from '@distrojs/content';
import { uploadMediaToken } from './contentCommon';

function base64Of(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('could not read the file'));
    reader.onload = () => {
      const url = reader.result as string; // readAsDataURL always yields a string
      resolve(url.slice(url.indexOf(',') + 1)); // strip the data-url prefix
    };
    reader.readAsDataURL(file);
  });
}

export function ensureMediaUpload(di: DiContainer, reference: IModuleReference): void {
  if (typeof window === 'undefined' || di.hasByToken(MEDIA_UPLOAD_TOKEN)) return;
  ensureServerActionClient(di);
  const fullId = fullServerModuleId({ namespace: reference.namespace, name: uploadMediaToken.serverModuleName ?? 'content', version: reference.version });
  di.registerValueOfToken(MEDIA_UPLOAD_TOKEN, {
    async upload(file: File): Promise<string> {
      if (!isAllowedMediaType(file.type)) throw new Error(`${file.type || 'this file'} is not an image we take (png, jpeg, gif, webp, avif)`);
      if (file.size > MAX_MEDIA_BYTES) throw new Error(`the picture is ${(file.size / 1024 / 1024).toFixed(1)} MB — the limit is ${MAX_MEDIA_BYTES / 1024 / 1024} MB`);
      const input = { name: file.name, type: file.type, data: await base64Of(file) };
      const result = await di.getByToken(SERVER_ACTION_EXECUTOR_TOKEN).executeServerAction<{ ok: boolean; url?: string; message?: string }>({
        request: { fullId, actionName: uploadMediaToken.actionName, input },
        requestHash: `${fullId}/${uploadMediaToken.actionName}#${file.name}#${file.size}`,
      });
      if (!result.output) throw new Error(result.error?.message ?? 'upload failed');
      if (!result.output.ok || !result.output.url) throw new Error(result.output.message ?? 'upload refused');
      return result.output.url;
    },
  });
}
