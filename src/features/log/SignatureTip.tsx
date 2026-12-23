import { tr } from '@/i18n';

/** 签名提示：状态、签名者与指纹。 */
export function SignatureTip({ text, signer, fingerprint }: { text: string; signer?: string; fingerprint?: string }) {
  return (
    <>
      {text}
      {signer && <div>{tr('Signed by:', '签名者：')} {signer}</div>}
      {fingerprint && <div>{tr('Signature fingerprint:', '签名指纹：')} {fingerprint}</div>}
    </>
  );
}
