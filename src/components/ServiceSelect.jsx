import { useState } from 'react';
import { SERVICE_GROUPS, serviceGroup } from '../lib/service-groups.js';
import { Select } from './ui.jsx';

// Shared catalogue filtering; permissions and available services come from the caller.
export default function ServiceSelect({ services, labelFor, value, onChange, ...props }) {
  const [category, setCategory] = useState('');
  const visible = services.filter((service) => !category || serviceGroup(service) === category);
  return <>
    <Select value={category} options={SERVICE_GROUPS} placeholder="Service category"
      aria-label={`${props['aria-label'] || 'Service'} category`}
      onChange={(event) => { setCategory(event.target.value); onChange({ target: { value: '' } }); }} />
    <Select {...props} value={value} onChange={onChange} options={visible.map((service) => [service.id, labelFor(service)])} />
  </>;
}
