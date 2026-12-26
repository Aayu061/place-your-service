export function ConnectionNotice({ connected }: { connected: boolean }) {
  return (
    <div role="status">
      {!connected && (
        <div
          style={{
            marginTop: '8px',
            padding: '6px 10px',
            borderRadius: 'var(--radius-md)',
            backgroundColor: 'rgba(245, 158, 11, 0.14)',
            border: '1px solid rgba(245, 158, 11, 0.4)',
            fontSize: '14px',
            fontWeight: 700,
            textAlign: 'center',
          }}
        >
          No internet. Your work is saved on this phone.
        </div>
      )}
    </div>
  );
}
