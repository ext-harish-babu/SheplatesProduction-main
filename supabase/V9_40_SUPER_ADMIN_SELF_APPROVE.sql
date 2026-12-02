-- V9_40: the Super Admin may approve a Connect vendor they created themselves.
-- Operations staff are still blocked from approving their own vendors (maker-checker), and every approval records
-- whether it was a self-approval in the audit log. Safe to run more than once.
CREATE OR REPLACE FUNCTION public.review_vendor_and_notify(target_vendor uuid, decision text, review_note text DEFAULT NULL::text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $function$
DECLARE
  owner uuid;
  creator uuid;
  vendor_kind_value text;
  verified boolean;
  cancelled_at timestamptz;
  actor uuid := auth.uid();
BEGIN
  IF decision NOT IN ('verified','changes_required','rejected','under_review') THEN
    RAISE EXCEPTION 'Invalid decision';
  END IF;

  SELECT owner_id,p0_created_by,vendor_kind,p0_cancelled_at
    INTO owner,creator,vendor_kind_value,cancelled_at
  FROM public.vendors
  WHERE id=target_vendor
  FOR UPDATE;
  IF vendor_kind_value IS NULL THEN RAISE EXCEPTION 'Vendor not found'; END IF;

  IF vendor_kind_value='p0_connect' AND cancelled_at IS NOT NULL THEN
    RAISE EXCEPTION 'Cancelled P0 vendors must be reactivated before review';
  END IF;

  IF vendor_kind_value='p0_connect' THEN
    IF NOT public.p0_actor_can(actor,'review') THEN
      RAISE EXCEPTION 'Not authorized to review P0 vendors';
    END IF;
    -- Operations staff can never approve a vendor they created. The Super Admin may, and the audit entry below records it.
    IF creator=actor AND public.current_app_role() IS DISTINCT FROM 'admin' THEN
      RAISE EXCEPTION 'The P0 creator cannot approve their own vendor';
    END IF;
    IF decision='verified' AND (
      NOT EXISTS (
        SELECT 1 FROM public.vendors vendor
        WHERE vendor.id=target_vendor
          AND vendor.latitude BETWEEN -90 AND 90
          AND vendor.longitude BETWEEN -180 AND 180
          AND vendor.service_radius_km BETWEEN 0.5 AND 100
          AND vendor.whatsapp_number ~ '^\+[1-9][0-9]{7,14}$'
      )
      OR EXISTS (
        SELECT 1 FROM public.vendors vendor
        WHERE vendor.id=target_vendor
          AND vendor.p0_fssai_required
          AND NOT EXISTS (
            SELECT 1 FROM public.vendor_documents document
            WHERE document.vendor_id=vendor.id
              AND document.document_type='food_certificate'
              AND document.document_number IS NOT NULL
              AND document.storage_path IS NOT NULL
              AND document.expiry_date>=current_date
          )
      )
    ) THEN
      RAISE EXCEPTION 'P0 vendor needs valid coordinates, WhatsApp and any required current FSSAI certificate';
    END IF;
  ELSIF public.current_app_role() NOT IN ('operations','admin') THEN
    RAISE EXCEPTION 'Not authorized';
  END IF;

  verified := decision='verified';
  UPDATE public.vendors
  SET verification_status=decision::public.verification_status,
      operational_status=(CASE WHEN verified THEN 'active' ELSE 'inactive' END)::public.operational_status,
      marketplace_visible=verified,
      connect_enabled=(vendor_kind_value='p0_connect' AND verified),
      store_open_today=CASE WHEN verified THEN store_open_today ELSE false END,
      updated_at=now()
  WHERE id=target_vendor;

  IF owner IS NOT NULL THEN
    INSERT INTO public.notifications(recipient_id,kind,title,body,entity_type,entity_id)
    VALUES(
      owner,
      'vendor_verification',
      CASE WHEN verified THEN 'Vendor verified' ELSE 'Verification update' END,
      CASE WHEN verified THEN 'Your store is approved. Open for the day and publish products.'
        ELSE coalesce(review_note,'Review the Operations decision and update the requested information.') END,
      'vendor',
      target_vendor::text
    );
  END IF;

  INSERT INTO public.audit_logs(actor_id,actor_role,action,entity_type,entity_id,after_data)
  VALUES(
    actor,
    public.current_app_role(),
    'vendor_verification',
    'vendor',
    target_vendor::text,
    jsonb_build_object('decision',decision,'note',review_note,'vendor_kind',vendor_kind_value,'self_approved',(creator IS NOT DISTINCT FROM actor))
  );
END
$function$;
