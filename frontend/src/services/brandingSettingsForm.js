export const brandingFormValues = (value = {}) => ({
  businessName: value.businessNameOverride || '',
  businessAddress: value.businessAddress || '',
  phoneNumber: value.phoneNumber || '',
  emailAddress: value.emailAddress || '',
  websiteUrl: value.websiteUrl || '',
  tagline: value.tagline || '',
  primaryBrandColor: value.primaryBrandColor || '',
  secondaryBrandColor: value.secondaryBrandColor || '',
  socialLinks: { instagram: value.socialLinks?.instagram || '', facebook: value.socialLinks?.facebook || '', linkedin: value.socialLinks?.linkedin || '' },
});

export function validateBrandingForm(values, file = null) {
  if (values.phoneNumber && (!/^[+\d][\d\s().-]{6,38}$/.test(values.phoneNumber) || values.phoneNumber.replace(/\D/g, '').length < 7)) return 'Enter a valid phone number.';
  if (values.emailAddress && !/^\S+@\S+\.\S+$/.test(values.emailAddress)) return 'Enter a valid email address.';
  for (const url of [values.websiteUrl, values.socialLinks.instagram, values.socialLinks.facebook, values.socialLinks.linkedin]) {
    if (url) { try { if (!['http:', 'https:'].includes(new URL(url).protocol)) return 'URLs must use HTTP or HTTPS.'; } catch { return 'Enter valid HTTP(S) URLs.'; } }
  }
  if (values.primaryBrandColor && !/^#[0-9a-f]{6}$/i.test(values.primaryBrandColor)) return 'Primary brand colour must use six-digit hex format.';
  if (values.secondaryBrandColor && !/^#[0-9a-f]{6}$/i.test(values.secondaryBrandColor)) return 'Secondary brand colour must use six-digit hex format.';
  if (file && (!['image/png', 'image/jpeg', 'image/svg+xml'].includes(file.type) || file.size > 5 * 1024 * 1024)) return 'Logo must be a PNG, JPG/JPEG or SVG image no larger than 5 MB.';
  return '';
}
