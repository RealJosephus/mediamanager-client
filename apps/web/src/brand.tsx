export function Brand() {
  return <picture className="brand">
    <source media="(max-width: 639px)" srcSet="./symbol.svg" width={32} height={32} />
    <img src="./brand.svg" width={180} height={32} alt="MediaManager" />
  </picture>;
}
