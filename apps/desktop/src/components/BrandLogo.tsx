interface BrandLogoProps {
  className: string;
}

export function BrandLogo({ className }: BrandLogoProps) {
  return (
    <span className={`brand-logo ${className}`} role="img" aria-label="Orvexa">
      <img className="brand-logo-light" src="/orvexa-logo.svg" alt="" width={174} height={42} decoding="async" aria-hidden="true" />
      <img className="brand-logo-dark" src="/orvexa-logo-dark.svg" alt="" width={174} height={42} decoding="async" aria-hidden="true" />
    </span>
  );
}
