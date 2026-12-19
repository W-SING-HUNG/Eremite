// Shared existing Local DOCX structural contract. Never resolves relationships.
export function hasDocxMainDocument(contentTypes,rootRelationships){
  const hasMainDocumentType=/PartName=["']\/word\/document\.xml["'][^>]*ContentType=["']application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document\.main\+xml["']/i.test(contentTypes)
    || /ContentType=["']application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document\.main\+xml["'][^>]*PartName=["']\/word\/document\.xml["']/i.test(contentTypes);
  const hasOfficeDocumentRelationship=/Type=["'][^"']*\/officeDocument["'][^>]*Target=["']\/?word\/document\.xml["']/i.test(rootRelationships)
    || /Target=["']\/?word\/document\.xml["'][^>]*Type=["'][^"']*\/officeDocument["']/i.test(rootRelationships);
  return hasMainDocumentType&&hasOfficeDocumentRelationship;
}
