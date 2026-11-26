import { useEffect, useRef, useState } from 'react';
import { DraftsContext } from './contexts';
import { api } from '../services/api';
export default function DraftsProvider({ userId, children }) {
  const [drafts,setDrafts]=useState([]); const [loading,setLoading]=useState(true); const [error,setError]=useState(null); const request=useRef(0);
  useEffect(()=>{const id=++request.current;const reset=setTimeout(()=>{setLoading(true);setError(null);setDrafts([]);},0);api.get('/content/drafts').then(({data})=>{if(id===request.current)setDrafts(data.drafts??[]);}).catch((e)=>{if(id===request.current)setError(e);}).finally(()=>{if(id===request.current)setLoading(false);});return()=>{clearTimeout(reset);request.current+=1;};},[userId]);
  async function save(values){const response=values.id?await api.patch(`/content/drafts/${values.id}`,values):await api.post('/content/drafts',values);const draft=response.data.draft;setDrafts((current)=>[draft,...current.filter((item)=>item._id!==draft._id&&item.id!==draft.id)]);return draft;}
  async function remove(id){await api.delete(`/content/drafts/${id}`);setDrafts((current)=>current.filter((item)=>item._id!==id&&item.id!==id));}
  async function duplicate(id){const response=await api.post(`/content/drafts/${id}/duplicate`);setDrafts((current)=>[response.data.draft,...current]);return response.data.draft;}
  return <DraftsContext.Provider value={{drafts,save,remove,duplicate,loading,error,retry:()=>{setError(null);setDrafts([]);}}}>{children}</DraftsContext.Provider>;
}
