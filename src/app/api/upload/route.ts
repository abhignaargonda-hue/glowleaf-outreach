import { NextResponse } from "next/server";
import { handleUpload } from "@/lib/upload";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req: Request) {
  try {
    let file: { name: string; bytes: ArrayBuffer } | null = null;
    try {
      const form = await req.formData();
      const f = form.get("file");
      if (f && typeof f === "object" && "arrayBuffer" in f) {
        file = { name: (f as File).name || "upload.xlsx", bytes: await (f as File).arrayBuffer() };
      }
    } catch {
      file = null; // not multipart: reported as "no file received"
    }
    const r = await handleUpload(file);
    return NextResponse.json(r.body, { status: r.httpStatus });
  } catch (e) {
    // Never a 500 for bad input: anything unexpected is reported, the app keeps running.
    return NextResponse.json(
      { status: "rejected", errors: [`Upload could not be processed: ${(e as Error).message}`], error_details: [] },
      { status: 400 },
    );
  }
}
