/**
 * A QR code to scan. Scanners need a light margin of four modules; the image
 * holds one, and the padding adds the rest in white, whatever the theme.
 */
export function QrImage({ src, alt, size }: { src: string; alt: string; size: number }) {
  return (
    <img
      src={src}
      alt={alt}
      width={size}
      height={size}
      // Not `bg-white`: there is no default Tailwind theme, so it has no CSS.
      className="box-content shrink-0 rounded-[4px] bg-[#fff] p-[16px]"
    />
  )
}
