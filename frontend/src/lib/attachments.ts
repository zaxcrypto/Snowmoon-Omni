export const ATTACHMENT_ACCEPT = ".sol,.rs,.ts,.tsx,.js,.jsx,.py,.md,.txt,.json";

export interface ReadAttachment {
  name: string;
  content: string;
  size: number;
}

export async function readAttachedFile(file: File): Promise<ReadAttachment> {
  return { name: file.name, content: await file.text(), size: file.size };
}

export async function readAttachedFiles(files: FileList | File[]): Promise<ReadAttachment[]> {
  return Promise.all([...files].map(readAttachedFile));
}
