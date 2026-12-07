function categoryNames(categories) {
  if (!categories) return [];
  const values = Array.isArray(categories) ? categories : [categories.primaryCategory, ...(categories.additionalCategories ?? [])];
  return values.filter(Boolean).map((category) => category.displayName || category.name).filter(Boolean);
}

function addressText(address) {
  if (!address) return null;
  return address.formattedAddress || [address.addressLines, address.locality, address.administrativeArea, address.postalCode].flat().filter(Boolean).join(', ') || null;
}

export default function BusinessProfileFacts({ profile }) {
  if (!profile) return null;
  const categories = categoryNames(profile.categories);
  const services = profile.serviceItems?.map((item) => item.structuredServiceItem?.service?.displayName || item.freeFormServiceItem?.label?.displayName).filter(Boolean) ?? [];
  const serviceArea = profile.serviceArea?.places?.placeInfos?.map((place) => place.placeName).filter(Boolean) ?? [];
  return <section className="card form-card" aria-label="Verified Google profile details">
    <div className="section-intro"><h2>Verified profile details</h2><p>Read from the selected Google Business Profile location.</p></div>
    <dl className="detail-grid">
      <div><dt>Business name</dt><dd>{profile.title || 'Unavailable'}</dd></div>
      <div><dt>Categories</dt><dd>{categories.length ? categories.join(', ') : 'Unavailable'}</dd></div>
      <div><dt>Address</dt><dd>{addressText(profile.storefrontAddress) || 'Unavailable'}</dd></div>
      <div><dt>Service area</dt><dd>{serviceArea.length ? serviceArea.join(', ') : 'Unavailable'}</dd></div>
      <div><dt>Services</dt><dd>{services.length ? services.join(', ') : 'Unavailable'}</dd></div>
    </dl>
    <p className="detail-text">Hours, attributes, appointment links and category changes require a verified Google update workflow and are not presented as editable until supported by the connected API.</p>
  </section>;
}
